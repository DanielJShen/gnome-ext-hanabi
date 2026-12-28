// Copyright (C) 2026 Jeff Shee <jeffshee8969@gmail.com> and contributors
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {GnomeShellOverride} from './gnomeShellOverride.js';
import {WaylandSubprocess} from './waylandSubprocess.js';
import {WindowManager} from './windowManager.js';
import {PlaybackState} from './playbackState.js';
import {AutoPause} from './autoPause.js';
import {HanabiPanelMenu} from './panelMenu.js';
import {Logger} from './logger.js';

const logger = new Logger('extension');

// Delay before relaunching the renderer after it exits (ms); longer after a crash.
const RENDERER_RELOAD_DELAY_MS = 100;
const RENDERER_RELOAD_DELAY_ON_ERROR_MS = 1000;
// Debounce for coalescing rapid monitors-changed events (ms).
const MONITORS_CHANGED_DEBOUNCE_MS = 500;

// An emitter paired with a signal handler id, disconnected together in disable().
type SignalConnection = [emitter: { disconnect(id: number): void }, id: number];

export default class HanabiExtension extends Extension {
    private isEnabled = false;

    // Settings and sub-components, created in enable() and torn down in disable().
    private settings: Gio.Settings | null = null;
    private playbackState: PlaybackState | null = null;
    private panelMenu: HanabiPanelMenu | null = null;
    private shellOverride: GnomeShellOverride | null = null;
    private windowManager: WindowManager | null = null;
    private autoPause: AutoPause | null = null;

    // Renderer subprocess and its relaunch timeout.
    private currentProcess: WaylandSubprocess | null = null;
    private launchRendererTimeoutId = 0;
    // Bumped whenever the tracked process is killed or replaced, so a
    // wait_async callback from a superseded process recognises it is stale.
    private launchGeneration = 0;
    private reloadTime = RENDERER_RELOAD_DELAY_MS;
    // Last seen monitor layout, to ignore 'monitors-changed' signals that change nothing.
    private lastMonitorLayout = '';
    private rendererSuspended = false;

    // Signal connections and pending timeouts, cleaned up in disable().
    private signalConnections: SignalConnection[] = [];
    private monitorsChangedTimeoutId = 0;
    private startupTimeoutId = 0;

    getPlaybackState(): PlaybackState {
        return this.playbackState!;
    }

    getShellOverride(): GnomeShellOverride {
        return this.shellOverride!;
    }

    enable(): void {
        logger.debug('Enabling');

        // Clean up any renderer processes orphaned by a previous/crashed session.
        this.killAllProcesses();

        this.settings = this.getSettings();
        this.playbackState = new PlaybackState();

        this.panelMenu = new HanabiPanelMenu(this);
        if (this.settings.get_boolean('show-panel-menu'))
            this.panelMenu.enable();

        const showPanelMenuChangedId = this.settings.connect(
            'changed::show-panel-menu',
            () => {
                if (this.settings!.get_boolean('show-panel-menu'))
                    this.panelMenu!.enable();
                else
                    this.panelMenu!.disable();
            }
        );
        this.signalConnections.push([this.settings, showPanelMenuChangedId]);

        // The renderer GPU is baked into the subprocess environment at spawn
        // time, so restart the renderer whenever the setting changes.
        const rendererGpuChangedId = this.settings.connect(
            'changed::renderer-gpu',
            () => {
                logger.debug('Renderer GPU setting changed; restarting renderer');
                this.killCurrentProcess();
            }
        );
        this.signalConnections.push([this.settings, rendererGpuChangedId]);

        this.shellOverride = new GnomeShellOverride(
            this.settings,
            () => this.recoverFromRendererStarvation()
        );
        this.shellOverride.enable();
        this.windowManager = new WindowManager();
        this.autoPause = new AutoPause(this);

        if (Main.layoutManager._startingUp) {
            const startupCompleteId = Main.layoutManager.connect(
                'startup-complete',
                () => this.scheduleInnerEnable()
            );
            this.signalConnections.push([Main.layoutManager, startupCompleteId]);
        } else {
            this.scheduleInnerEnable();
        }
    }

    // A screen lock can cycle this extension through disable() and enable() several
    // times in a row, so disable() must cancel this timeout.
    // Otherwise innerEnable() runs once per cycle.
    private scheduleInnerEnable(): void {
        this.startupTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            this.settings!.get_int('startup-delay'),
            () => {
                this.startupTimeoutId = 0;
                this.innerEnable();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    private innerEnable(): void {
        logger.debug('Activating overrides and starting renderer');
        this.lastMonitorLayout = this.getMonitorLayout();
        this.shellOverride!.activate();
        this.windowManager!.enable();
        this.autoPause!.enable();

        const monitorsChangedId = Main.layoutManager.connect(
            'monitors-changed',
            () => {
                if (this.monitorsChangedTimeoutId)
                    GLib.source_remove(this.monitorsChangedTimeoutId);
                this.monitorsChangedTimeoutId = GLib.timeout_add(
                    GLib.PRIORITY_DEFAULT,
                    MONITORS_CHANGED_DEBOUNCE_MS,
                    () => {
                        this.monitorsChangedTimeoutId = 0;
                        // 'monitors-changed' is also emitted without a real change
                        // (e.g. by our own Blur my Shell workaround in gnomeShellOverride).
                        // Only restart the renderer when the monitor layout really changed.
                        const layout = this.getMonitorLayout();
                        if (layout === this.lastMonitorLayout) {
                            logger.debug('Monitor layout unchanged; keeping renderer');
                            return GLib.SOURCE_REMOVE;
                        }
                        this.lastMonitorLayout = layout;
                        this.killCurrentProcess();
                        return GLib.SOURCE_REMOVE;
                    }
                );
            }
        );
        this.signalConnections.push([Main.layoutManager, monitorsChangedId]);

        const sessionModeUpdatedId = Main.sessionMode.connect('updated', () => {
            this.onSessionModeUpdated();
        });
        this.signalConnections.push([Main.sessionMode, sessionModeUpdatedId]);

        const showOnLockScreenChangedId = this.settings!.connect(
            'changed::show-on-lock-screen',
            () => this.onSessionModeUpdated()
        );
        this.signalConnections.push([this.settings!, showOnLockScreenChangedId]);

        this.isEnabled = true;
        this.cancelPendingLaunch();
        this.launchRenderer();
    }

    private onSessionModeUpdated(): void {
        const isLockScreen = Main.sessionMode.currentMode === 'unlock-dialog';
        const showOnLockScreen = this.settings?.get_boolean('show-on-lock-screen') ?? true;

        if (isLockScreen && !showOnLockScreen)
            this.suspendRenderer();
        else if (!isLockScreen || showOnLockScreen)
            this.resumeRenderer();
    }

    private suspendRenderer(): void {
        if (this.rendererSuspended)
            return;
        logger.debug('Suspending renderer (lock screen)');
        this.rendererSuspended = true;
        // killCurrentProcess() cancels any pending relaunch and, because the
        // renderer is suspended, does not schedule a new one.
        this.killCurrentProcess();
    }

    private resumeRenderer(): void {
        if (!this.rendererSuspended)
            return;
        logger.debug('Resuming renderer');
        this.rendererSuspended = false;
        if (this.isEnabled && !this.currentProcess) {
            this.cancelPendingLaunch();
            this.launchRenderer();
        }
    }

    /**
     * Renderer starved (see RENDERER_STARVATION_TIMEOUT_MS in wallpaper.ts):
     * its window actor was likely destroyed while the process stayed alive,
     * leaving wait_async silent. Kill the process — which schedules the
     * relaunch itself — or launch a fresh one if none is pending.
     */
    private recoverFromRendererStarvation(): void {
        if (!this.isEnabled || this.rendererSuspended)
            return;

        if (this.currentProcess) {
            logger.warn('Renderer starved (process alive, window missing); restarting renderer');
            this.killCurrentProcess();
        } else if (!this.launchRendererTimeoutId) {
            logger.warn('Renderer starved (no renderer process); launching renderer');
            this.launchRenderer();
        }
    }

    private launchRenderer(): void {
        if (!this.settings)
            return;

        const videoPath = this.settings.get_string('video-path');
        if (videoPath === '')
            this.openPreferences();

        // Launching over a live process would orphan it: its wait_async is
        // superseded and nothing left to kill it. Replace it instead.
        // (killCurrentProcess() would also schedule a relaunch we don't want
        // here — we are launching one right now.)
        if (this.currentProcess?.subprocess) {
            logger.warn('Launching renderer over a live one; replacing it');
            this.currentProcess.cancellable?.cancel();
            this.currentProcess.subprocess.send_signal(15);
        }

        const generation = ++this.launchGeneration;
        logger.debug(`Launching renderer (video: ${videoPath})`);

        this.reloadTime = RENDERER_RELOAD_DELAY_MS;
        const argv: string[] = [];
        argv.push('gjs', '-m', GLib.build_filenamev([this.path, 'renderer', 'renderer.js']));
        argv.push('-P', this.path);
        argv.push('-F', videoPath);

        this.currentProcess = new WaylandSubprocess();
        this.currentProcess.setCwd(GLib.get_home_dir());

        // Apply the GPU selection to the renderer process. Must happen before
        // spawn(), because the launcher is consumed by Meta.WaylandClient.
        const rendererGpu = this.settings.get_int('renderer-gpu');
        if (rendererGpu === 1) {
            // Force the NVIDIA GPU: PRIME render offload for rendering and
            // the nvidia VA driver for NVDEC hardware decoding.
            this.currentProcess.setenv('__NV_PRIME_RENDER_OFFLOAD', '1');
            this.currentProcess.setenv('__GLX_VENDOR_LIBRARY_NAME', 'nvidia');
            this.currentProcess.setenv('LIBVA_DRIVER_NAME', 'nvidia');
        } else if (rendererGpu === 2) {
            // Force the AMD GPU: non-primary Mesa render node and radeonsi
            // VA decoding.
            this.currentProcess.setenv('DRI_PRIME', '1');
            this.currentProcess.setenv('LIBVA_DRIVER_NAME', 'radeonsi');
        }

        this.currentProcess.spawn(argv);
        this.windowManager!.setWaylandClient(this.currentProcess);

        this.currentProcess.subprocess!.wait_async(null, (obj, res) => {
            obj!.wait_finish(res);
            if (generation !== this.launchGeneration)
                return;

            if (obj!.get_if_exited()) {
                const retval = obj!.get_exit_status();
                if (retval !== 0)
                    this.reloadTime = RENDERER_RELOAD_DELAY_ON_ERROR_MS;
            } else {
                this.reloadTime = RENDERER_RELOAD_DELAY_ON_ERROR_MS;
            }
            this.currentProcess = null;
            this.windowManager?.setWaylandClient(null);

            if (this.isEnabled && !this.rendererSuspended) {
                logger.debug(`Renderer exited; relaunching in ${this.reloadTime}ms`);
                this.scheduleRelaunch();
            }
        });
    }

    disable(): void {
        logger.debug('Disabling');

        // Cleared first so killCurrentProcess() doesn't re-arm the relaunch
        // timeout, and so a late wait_async callback can't either.
        this.isEnabled = false;

        if (this.startupTimeoutId) {
            GLib.source_remove(this.startupTimeoutId);
            this.startupTimeoutId = 0;
        }

        this.killCurrentProcess();
        this.rendererSuspended = false;

        this.signalConnections.forEach(([emitter, id]) => emitter.disconnect(id));
        this.signalConnections = [];

        this.settings = null;
        this.playbackState?.destroy();
        this.playbackState = null;
        this.panelMenu?.disable();
        this.shellOverride?.disable();
        this.windowManager?.disable();
        this.autoPause?.disable();

        if (this.monitorsChangedTimeoutId) {
            GLib.source_remove(this.monitorsChangedTimeoutId);
            this.monitorsChangedTimeoutId = 0;
        }
    }

    private getMonitorLayout(): string {
        return Main.layoutManager.monitors
            .map(m => `${m.x},${m.y},${m.width}x${m.height}@${m.geometryScale}`)
            .join(';');
    }

    private cancelPendingLaunch(): void {
        if (this.launchRendererTimeoutId) {
            GLib.source_remove(this.launchRendererTimeoutId);
            this.launchRendererTimeoutId = 0;
        }
    }

    private scheduleRelaunch(): void {
        this.cancelPendingLaunch();
        this.launchRendererTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            this.reloadTime,
            () => {
                this.launchRendererTimeoutId = 0;
                if (this.isEnabled && !this.rendererSuspended)
                    this.launchRenderer();
                return false;
            }
        );
    }

    private killCurrentProcess(): void {
        this.launchGeneration++;
        this.cancelPendingLaunch();

        if (this.currentProcess?.subprocess) {
            logger.debug('Killing current renderer process');
            this.currentProcess.cancellable?.cancel();
            this.currentProcess.subprocess.send_signal(15);
        }
        this.currentProcess = null;
        this.windowManager?.setWaylandClient(null);

        if (this.isEnabled && !this.rendererSuspended)
            this.scheduleRelaunch();
    }

    private killAllProcesses(): void {
        const procFolder = Gio.File.new_for_path('/proc');
        if (!procFolder.query_exists(null))
            return;

        const fileEnum = procFolder.enumerate_children(
            'standard::*',
            Gio.FileQueryInfoFlags.NONE,
            null
        );
        let info: Gio.FileInfo | null;
        while ((info = fileEnum.next_file(null))) {
            const filename = info.get_name();
            if (!filename)
                break;

            const processPath = GLib.build_filenamev(['/proc', filename, 'cmdline']);
            const processUser = Gio.File.new_for_path(processPath);
            if (!processUser.query_exists(null))
                continue;

            const [binaryData] = processUser.load_bytes(null);
            let contents = '';
            const readData = binaryData.get_data();
            if (readData) {
                for (let i = 0; i < readData.length; i++) {
                    if (readData[i] < 32)
                        contents += ' ';
                    else
                        contents += String.fromCharCode(readData[i]);
                }
            }
            // Must match the argv built in launchRenderer().
            const path = `gjs -m ${GLib.build_filenamev([this.path, 'renderer', 'renderer.js'])}`;
            if (contents.startsWith(path)) {
                logger.debug(`Killing orphaned renderer process (pid ${filename})`);
                const proc = new Gio.Subprocess({argv: ['/bin/kill', filename]});
                proc.init(null);
                proc.wait(null);
            }
        }
    }
}
