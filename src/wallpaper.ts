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

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';
import Graphene from 'gi://Graphene';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Logger} from './logger.js';
import {RoundedCornersEffect} from './roundedCornersEffect.js';
import {APPLICATION_ID} from './constants.js';

const logger = new Logger('wallpaper');
// Ref: https://gitlab.gnome.org/GNOME/gnome-shell/-/blob/main/js/ui/layout.js
const BACKGROUND_FADE_ANIMATION_TIME = 1000;
// Interval for polling until the renderer window appears (ms).
const RENDERER_POLL_INTERVAL_MS = 1000;
// How long the renderer window may stay missing before the renderer is
// presumed starved — e.g. its window actor was destroyed while the process
// stayed alive, leaving nothing to clone — and restarted via
// onRendererStarved. It normally appears within seconds of launch.
const RENDERER_STARVATION_TIMEOUT_MS = 30000;

export const LiveWallpaper = GObject.registerClass(
    class LiveWallpaper extends St.Widget {
        // Background actor we sit on, and values derived from it.
        private backgroundActor: Meta.BackgroundActor;
        // Meta.BackgroundGroup normally, or an St.Widget (with style_class) on the lock screen.
        private metaBackgroundGroup: Clutter.Actor | null;
        // Monitor this wallpaper sits on; public so GnomeShellOverride can
        // apply per-monitor visibility (see setWallpaperVisibility()).
        monitorIndex: number;

        // Injected dependencies.
        private settings: Gio.Settings;
        // Returns all window actors unfiltered (renderer windows are hidden from the
        // public get_window_actors by GnomeShellOverride); injected so getRenderer can find them.
        private getWindowActors: () => Meta.WindowActor[];
        // Invoked when the poll in applyWallpaper gives up on a missing
        // renderer window; the extension restarts the renderer process.
        private onRendererStarved?: () => void;

        // Lifecycle bookkeeping, cleaned up on destroy.
        private isDisposed = false;
        private rendererPollTimeoutId = 0;
        // Monotonic time (µs) at which the in-flight renderer poll gives up
        // and requests a renderer restart; 0 while no poll is in flight.
        private rendererStarveDeadlineAt = 0;
        // Rate-limiting state for the getRenderer() rejection diagnostics
        // (see logRendererRejection): kind of the last rejection and the
        // monotonic time (µs) it was logged at.
        private lastRejectKind = '';
        private lastRejectDiagAt = 0;
        private settingsChangedIds: number[] = [];

        // The wallpaper clone and its source-destroy handler.
        private wallpaper: Clutter.Clone | null = null;
        private sourceDestroyId: number | null = null;

        // Desired visibility for the per-monitor pause feature; false while a
        // maximized or fullscreen window covers this monitor.
        private wallpaperVisible = true;

        // Rendering effect and monitor geometry, set up in the constructor.
        private roundedCornersEffect!: RoundedCornersEffect;
        private monitorWidth!: number;
        private monitorHeight!: number;

        constructor(
            backgroundActor: Meta.BackgroundActor,
            settings: Gio.Settings,
            getWindowActors: () => Meta.WindowActor[],
            onRendererStarved?: () => void
        ) {
            super({
                layout_manager: new Clutter.BinLayout(),
                width: backgroundActor.width,
                height: backgroundActor.height,
                x_expand: true,
                y_expand: true,
                opacity: 0,
            });
            this.backgroundActor = backgroundActor;
            this.metaBackgroundGroup = backgroundActor.get_parent();
            this.monitorIndex = this.backgroundActor.monitor;
            this.settings = settings;
            this.getWindowActors = getWindowActors;
            this.onRendererStarved = onRendererStarved;

            this.connect('destroy', () => {
                this.isDisposed = true;
                if (this.rendererPollTimeoutId) {
                    GLib.source_remove(this.rendererPollTimeoutId);
                    this.rendererPollTimeoutId = 0;
                }
                for (const id of this.settingsChangedIds)
                    this.settings.disconnect(id);
                this.settingsChangedIds = [];
                if (this.wallpaper) {
                    if (this.sourceDestroyId) {
                        this.wallpaper.source?.disconnect(this.sourceDestroyId);
                        this.sourceDestroyId = null;
                    }
                    this.wallpaper.set_source(null);
                    this.wallpaper.destroy();
                    this.wallpaper = null;
                }
            });

            const {width, height} = Main.layoutManager.monitors[this.monitorIndex];
            this.monitorWidth = width;
            this.monitorHeight = height;

            backgroundActor.layout_manager = new Clutter.BinLayout();
            backgroundActor.add_child(this);

            this.roundedCornersEffect = new RoundedCornersEffect();
            this.backgroundActor.add_effect(this.roundedCornersEffect);

            this.setRoundedClipRadius(0.0);
            this.setBorderStroke(this.settings.get_int('border-stroke'));
            this.setBorderColor([1.0, 0.0, 0.0, 1.0]);

            this.settingsChangedIds.push(
                this.settings.connect('changed::border-stroke', () => {
                    this.setBorderStroke(this.settings.get_int('border-stroke'));
                    this.backgroundActor?.queue_redraw();
                })
            );
            this.setRoundedClipBounds(0, 0, this.monitorWidth, this.monitorHeight);

            this.connect('notify::allocation', () => this.applyBounds());

            this.applyWallpaper();
        }

        isLockScreen(): boolean {
            const group = this.metaBackgroundGroup as (Clutter.Actor & { style_class?: string }) | null;
            return group?.style_class?.includes('screen-shield-background') ?? false;
        }

        private applyBounds(): void {
            const monitor = Main.layoutManager.monitors[this.monitorIndex];
            if (!monitor)
                return;
            const workArea = Main.layoutManager.getWorkAreaForMonitor(this.monitorIndex);
            const panelOffset = (workArea.y - monitor.y) / monitor.height * this.backgroundActor.height;
            this.roundedCornersEffect.setBounds(
                [0, panelOffset, this.width, this.height]
            );
        }

        setRoundedClipRadius(radius: number): void {
            if (this.isDisposed)
                return;
            this.roundedCornersEffect.setClipRadius(radius);
        }

        setRoundedClipBounds(x1: number, y1: number, x2: number, y2: number): void {
            if (this.isDisposed)
                return;
            this.roundedCornersEffect.setBounds([x1, y1, x2, y2]);
        }

        setBorderStroke(stroke: number): void {
            if (this.isDisposed)
                return;
            this.roundedCornersEffect.setBorderStroke(stroke);
        }

        setBorderColor(color: number[]): void {
            if (this.isDisposed)
                return;
            this.roundedCornersEffect.setBorderColor(color);
        }

        private applyWallpaper(): void {
            if (this.isDisposed)
                return;
            logger.debug('Applying wallpaper...');
            const operation = (): boolean => {
                if (this.isDisposed) {
                    logger.debug('LiveWallpaper disposed, stopping wallpaper operation');
                    return false;
                }

                const renderer = this.getRenderer();
                if (renderer) {
                    this.wallpaper = new Clutter.Clone({
                        source: renderer,
                        pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
                    });
                    this.wallpaper.connect('destroy', () => {
                        this.wallpaper = null;
                    });
                    this.sourceDestroyId = this.wallpaper.source!.connect(
                        'destroy',
                        () => {
                            if (this.wallpaper)
                                this.wallpaper.destroy();
                            if (!this.isDisposed)
                                this.applyWallpaper();
                        }
                    );
                    this.add_child(this.wallpaper);
                    // Respect a hide requested before the renderer appeared
                    // (per-monitor pause), so a covered monitor stays hidden.
                    this.fade(this.wallpaperVisible);
                    logger.debug('Wallpaper applied');
                    this.rendererPollTimeoutId = 0;
                    this.rendererStarveDeadlineAt = 0;
                    return false;
                } else {
                    // No renderer window: ask the extension to restart it and
                    // re-arm the deadline, so restarts that do not help are
                    // retried (see RENDERER_STARVATION_TIMEOUT_MS). The
                    // extension logs when it acts; a declined restart (e.g.
                    // lock-screen suspension) adds nothing to the journal.
                    const now = GLib.get_monotonic_time();
                    if (this.rendererStarveDeadlineAt && now >= this.rendererStarveDeadlineAt) {
                        this.rendererStarveDeadlineAt =
                            now + RENDERER_STARVATION_TIMEOUT_MS * 1000;
                        this.onRendererStarved?.();
                    }
                    return true;
                }
            };

            if (operation()) {
                // Arm only when no poll is in flight; re-arming over a live
                // source would leak it.
                if (!this.rendererPollTimeoutId) {
                    this.rendererStarveDeadlineAt =
                        GLib.get_monotonic_time() + RENDERER_STARVATION_TIMEOUT_MS * 1000;
                    this.rendererPollTimeoutId = GLib.timeout_add(
                        GLib.PRIORITY_DEFAULT,
                        RENDERER_POLL_INTERVAL_MS,
                        operation
                    );
                }
            }
        }

        private getRenderer(): Clutter.Actor | null {
            // Renderer windows are hidden from the public get_window_actors, so use the
            // injected unfiltered accessor to find them.
            const allWindowActors = this.getWindowActors();
            const hanabiWindowActors = allWindowActors.filter(
                actor => actor.meta_window?.title?.includes(APPLICATION_ID)
            );

            const numMonitors = global.display.get_n_monitors();
            if (hanabiWindowActors.length < numMonitors) {
                const kind = hanabiWindowActors.length === 0
                    ? 'no renderer window listed'
                    : 'fewer renderer windows than monitors';
                this.logRendererRejection(
                    kind,
                    `found ${hanabiWindowActors.length}, monitors ${numMonitors}`,
                    allWindowActors
                );
                return null;
            }

            const monitorIndices = hanabiWindowActors.map(actor => actor.meta_window!.get_monitor());
            const uniqueMonitorIndices = new Set(monitorIndices);
            if (uniqueMonitorIndices.size !== monitorIndices.length) {
                this.logRendererRejection(
                    'duplicate monitor indices',
                    `monitors [${monitorIndices}]`,
                    allWindowActors
                );
                return null;
            }

            const monitorIndex = this.backgroundActor.monitor;
            const renderer = hanabiWindowActors.find(
                actor => actor.meta_window!.get_monitor() === monitorIndex
            );

            if (!renderer) {
                this.logRendererRejection(
                    'no renderer window for this monitor',
                    `monitor ${monitorIndex}, found [${monitorIndices}]`,
                    allWindowActors
                );
            }

            return renderer ?? null;
        }

        // Rejection diagnostics: while the screen stays black, getRenderer()
        // keeps rejecting, but the old debug-only lines are invisible with
        // debug-mode off, so one journal capture cannot tell WHY. Log at warn
        // level, rate-limited to one line per rejection kind per starvation
        // period (the first occurrence of a kind always logs immediately),
        // with a dump of what the compositor actually lists — so window-
        // absent, title-mismatch, and monitor-mismatch are distinguishable.
        private logRendererRejection(
            kind: string,
            detail: string,
            allWindowActors: Meta.WindowActor[]
        ): void {
            const now = GLib.get_monotonic_time();
            if (kind === this.lastRejectKind &&
                now - this.lastRejectDiagAt < RENDERER_STARVATION_TIMEOUT_MS * 1000)
                return;
            this.lastRejectKind = kind;
            this.lastRejectDiagAt = now;
            logger.warn(
                `getRenderer rejected: ${kind} (${detail}); ` +
                `window actors: ${this.describeWindowActors(allWindowActors)}`
            );
        }

        private describeWindowActors(actors: Meta.WindowActor[]): string {
            if (actors.length === 0)
                return 'none';
            return actors.map(actor => {
                const title = actor.meta_window?.title ?? '<no meta_window>';
                const monitor = actor.meta_window ? actor.meta_window.get_monitor() : -1;
                // Test stubs may lack the property; degrade to '?'.
                const mapped = typeof actor.mapped === 'boolean' ? actor.mapped : '?';
                return `"${title}" monitor=${monitor} mapped=${mapped}`;
            }).join('; ');
        }

        /**
         * Show or hide this monitor's wallpaper (per-monitor pause). Repeated
         * calls with the unchanged value are ignored, so frequent state
         * updates don't restart the fade. The desired state is remembered and
         * applied again when the wallpaper clone is (re)created.
         *
         * @param {boolean} visible
         */
        setWallpaperVisible(visible: boolean): void {
            if (this.isDisposed)
                return;
            if (this.wallpaperVisible === visible)
                return;
            this.wallpaperVisible = visible;
            this.fade(visible);
        }

        private fade(visible = true): void {
            if (this.isDisposed)
                return;
            this.ease({
                opacity: visible ? 255 : 0,
                duration: BACKGROUND_FADE_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }
);

export type LiveWallpaper = InstanceType<typeof LiveWallpaper>;
