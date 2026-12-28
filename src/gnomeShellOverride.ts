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
import Meta from 'gi://Meta';
import St from 'gi://St';
import Shell from 'gi://Shell';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

import {LiveWallpaper} from './wallpaper.js';
import {APPLICATION_ID} from './constants.js';
import {Logger} from './logger.js';

const logger = new Logger('override');

// Delay before forcing a workarea/monitor refresh after reloading backgrounds (ms).
const BACKGROUND_RELOAD_REFRESH_DELAY_MS = 500;

// Marks functions Hanabi installs as shell-method wrappers. gnome-shell can
// create an extension object twice (see DING's "Correct fix for double
// enabling"), and toggling Hanabi while another shell-modifying extension
// (e.g. DING) restores or re-wraps methods can leave a Hanabi wrapper on a
// prototype. Without this marker, a later enable() would wrap the stale
// wrapper, InjectionManager would save the wrapper as the "original", and
// every toggle cycle would add another link to the call chain until
// originalMethod.call() overflows the stack ("too much recursion").
const HANABI_WRAPPER = Symbol('hanabiWrapper');

// A shell method as installed on a prototype: any receiver, any arguments,
// any return. Named so the code never has to spell the `Function` type,
// which the linter rejects because it accepts any function-like value.
type ShellMethod = (...args: any[]) => any;

// True originals of the methods Hanabi overrides, keyed per prototype object.
// Lets overrideMethodSafely() restore the true original before wrapping a
// stale Hanabi wrapper, so the call chain never grows.
const trueOriginals = new WeakMap<object, Map<string, ShellMethod>>();

// Last-resort enumeration for when the get_window_actors chain is broken and
// no usable true original remains: if Hanabi captured a third-party wrapper
// (DING's) as its original and that wrapper's disable()/enable() cycles left
// it broken, the recorded true original is the thrower itself, gets excluded,
// and the chain collapses to [] — the wallpaper goes black because
// LiveWallpaper never finds its renderer window. Mirrors mutter's
// shell_global_get_window_actors(): skip destroyed actors, keep compositor
// order; not overridable by extensions. undefined if even this fails (e.g.
// early startup), so callers fall through to their cached results instead.
// Its failure is rare but silent (callers just serve cached results), so
// log the first one: it tells a future blackout apart from a destroyed
// renderer window, which leaves this enumeration working but window-less.
let enumerationFailedLogged = false;

const enumerateCompositorWindowActors = (): Meta.WindowActor[] | undefined => {
    try {
        // The GIR types this as Clutter.Actor[]; C returns MetaWindowActors.
        const actors = global.compositor.get_window_actors() as Meta.WindowActor[];
        return actors.filter((actor: Meta.WindowActor) => !actor.is_destroyed());
    } catch (e) {
        if (!enumerationFailedLogged) {
            enumerationFailedLogged = true;
            logger.warn('compositor window-actor enumeration failed; serving cached results', e);
        }
        return undefined;
    }
};

export class GnomeShellOverride {
    // Method patching, plus the original get_window_actors captured from our override of it
    // (the override hides renderer windows, so LiveWallpaper uses this to still find them).
    private injectionManager = new InjectionManager();
    private getAllWindowActors: () => Meta.WindowActor[] = () => global.get_window_actors();

    // Live wallpaper actors we've injected.
    private wallpaperActors = new Set<LiveWallpaper>();

    // Monitors whose live wallpaper should be hidden (per-monitor pause).
    // Remembered so wallpapers injected later (background reload, renderer
    // restart) start in the right state instead of always fading in.
    private hiddenMonitors = new Set<number>();

    // Settings and its tracked signal connections.
    private settings: Gio.Settings;
    private settingsChangedIds: number[] = [];
    private isEnabled = false;

    // Set by activate(). The overrides are installed earlier, in enable(), but they
    // only inject live wallpapers once this is true.
    private isActive = false;

    // Passed through to each LiveWallpaper; invoked when the renderer window
    // stays missing past the starvation timeout (see wallpaper.ts).
    private onRendererStarved?: () => void;

    constructor(settings: Gio.Settings, onRendererStarved?: () => void) {
        this.settings = settings;
        this.onRendererStarved = onRendererStarved;
    }

    /**
     * Install a Hanabi wrapper for one shell method, guarding against
     * re-wrapping a stale Hanabi wrapper left on the prototype by a previous
     * instance of this extension (gnome-shell can instantiate extensions
     * twice) or by a restore race with another shell-modifying extension.
     * Wrapping a wrapper would make InjectionManager save the wrapper as the
     * "original" and grow the call chain on every toggle cycle. If the true
     * original is unknown, the override is skipped so the chain cannot grow.
     *
     * @param {object} proto
     * @param {string} methodName
     * @param {Function} factory
     */
    private overrideMethodSafely(
        proto: object,
        methodName: string,
        factory: (originalMethod: any) => any
    ): void {
        const protoRecord = proto as Record<string, unknown>;
        const current = protoRecord[methodName];

        if (typeof current === 'function' && (current as unknown as Record<symbol, unknown>)[HANABI_WRAPPER]) {
            const trueOriginal = trueOriginals.get(proto)?.get(methodName);
            if (trueOriginal) {
                logger.debug(`Replacing stale Hanabi wrapper of ${methodName} with the true original`);
                protoRecord[methodName] = trueOriginal;
            } else {
                logger.warn(`Skipping override of ${methodName}: already wrapped by Hanabi and the true original is unknown`);
                return;
            }
        }

        const original = protoRecord[methodName];
        const wrapper = factory(original);
        (wrapper as Record<symbol, unknown>)[HANABI_WRAPPER] = true;

        let originals = trueOriginals.get(proto);
        if (!originals) {
            originals = new Map();
            trueOriginals.set(proto, originals);
        }
        if (!originals.has(methodName))
            originals.set(methodName, original as ShellMethod);

        // InjectionManager.overrideMethod() takes a FACTORY, not a function
        // to install directly: it is invoked exactly once at install time as
        // createOverrideFunc(originalMethod) and installs the RETURN VALUE
        // (see gnome-shell js/extensions/extension.js, identical for GNOME
        // 45-50). Passing the pre-built wrapper itself would make the
        // installer call it immediately with `this === undefined`, running
        // the original shell method against an undefined receiver while
        // enable() is still in progress — which aborts enable() before the
        // renderer is launched. Hand it a factory that returns the wrapper.
        //
        // The generic InjectionManager typing is erased by this helper, so
        // cast; each call site's factory keeps its own argument types.
        (this.injectionManager.overrideMethod as (p: object, m: string, f: unknown) => void)(
            proto,
            methodName,
            () => wrapper
        );
    }

    private reloadBackgrounds(): void {
        logger.debug('Reloading backgrounds');
        this.wallpaperActors.forEach(actor => actor.destroy());
        this.wallpaperActors.clear();

        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            Main.layoutManager._updateBackgrounds();
            if (Main.screenShield?._dialog?._updateBackgrounds != null)
                Main.screenShield._dialog._updateBackgrounds();

            try {
                Main.overview._overview._controls._workspacesDisplay._updateWorkspacesViews();
            } catch {
                // Suppress errors from extension conflicts (e.g. DING) during background reload
            }
            return GLib.SOURCE_REMOVE;
        });

        GLib.timeout_add(GLib.PRIORITY_DEFAULT, BACKGROUND_RELOAD_REFRESH_DELAY_MS, () => {
            // _enabledExtensions (uuid list) is a private field not in the typed API.
            const {_enabledExtensions} = Main.extensionManager as {_enabledExtensions?: string[]};
            if (_enabledExtensions?.includes('blur-my-shell@aunetx'))
                Main.layoutManager.emit('monitors-changed');

            global.display.emit('workareas-changed');
            return GLib.SOURCE_REMOVE;
        });
    }

    private reloadLockScreenBackgrounds(): void {
        logger.debug('Reloading lock screen backgrounds');
        for (const actor of [...this.wallpaperActors]) {
            if (actor.isLockScreen())
                actor.destroy();
        }

        global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            if (Main.screenShield?._dialog?._updateBackgrounds != null)
                Main.screenShield._dialog._updateBackgrounds();
            return GLib.SOURCE_REMOVE;
        });
    }

    /**
     * Show or hide the live wallpaper per monitor (per-monitor pause):
     * monitors in hiddenMonitors are faded out, the rest faded in. Passing an
     * empty set restores every wallpaper. The set is remembered, so wallpapers
     * injected afterwards start in the state current for their monitor.
     *
     * @param {Set<number>} hiddenMonitors
     */
    setWallpaperVisibility(hiddenMonitors: Set<number>): void {
        this.hiddenMonitors = new Set(hiddenMonitors);
        for (const actor of this.wallpaperActors)
            actor.setWallpaperVisible(!this.hiddenMonitors.has(actor.monitorIndex));
    }

    // Call this synchronously from the extension's enable(). GNOME Shell only rebases
    // extensions that come later in its enable order. If these overrides are installed
    // after an extension that comes later in that order, its disable() puts back the
    // method it saved and removes these overrides too (background-logo does this on
    // every screen lock).
    enable(): void {
        // InjectionManager saves only the latest method per name, so a second install
        // would treat the first override as the original and clear() would restore it.
        if (this.isEnabled)
            return;
        this.isEnabled = true;

        logger.debug('Installing overrides');

        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const thisRef = this;

        // -----------------------------------------------------------------
        // Live wallpaper: inject a video actor behind each background actor.
        // -----------------------------------------------------------------

        this.overrideMethodSafely(
            Background.BackgroundManager.prototype,
            '_createBackgroundActor',
            originalMethod => {
                return function (this: Background.BackgroundManager) {
                    const backgroundActor = originalMethod.call(this);

                    if (!thisRef.isActive)
                        return backgroundActor;

                    const isLockScreen = (this._container as (Clutter.Actor & { style_class?: string }) | null)?.style_class?.includes('screen-shield-background') ?? false;
                    if (isLockScreen && !thisRef.settings.get_boolean('show-on-lock-screen')) {
                        logger.debug('Skipping live wallpaper on lock screen');
                        return backgroundActor;
                    }

                    logger.debug(`Injecting live wallpaper (monitor ${backgroundActor.monitor})`);
                    this.wallpaperActor = new LiveWallpaper(
                        backgroundActor as Meta.BackgroundActor,
                        thisRef.settings,
                        thisRef.getAllWindowActors,
                        thisRef.onRendererStarved
                    );
                    thisRef.wallpaperActors.add(this.wallpaperActor);

                    // Start in the current per-monitor visibility state: a
                    // wallpaper injected while its monitor is covered must not
                    // fade in.
                    this.wallpaperActor.setWallpaperVisible(
                        !thisRef.hiddenMonitors.has(backgroundActor.monitor)
                    );

                    this.wallpaperActor.connect('destroy', (actor: LiveWallpaper) => {
                        thisRef.wallpaperActors.delete(actor);
                        if (this.wallpaperActor === actor)
                            this.wallpaperActor = undefined;
                    });

                    return backgroundActor;
                };
            }
        );

        // -----------------------------------------------------------------
        // Rounded corner: apply our radius to the workspace background actor.
        // -----------------------------------------------------------------

        this.overrideMethodSafely(
            Workspace.WorkspaceBackground.prototype,
            '_updateBorderRadius',
            (originalMethod: () => void) => {
                return function (this: Workspace.WorkspaceBackground) {
                    originalMethod.call(this);

                    const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
                    const cornerRadius = scaleFactor * thisRef.settings.get_int('corner-radius');

                    const radius = cornerRadius * this._stateAdjustment.value;
                    this._bgManager.wallpaperActor?.setRoundedClipRadius(radius);
                    const backgroundContent = this._bgManager.backgroundActor?.content;
                    if (backgroundContent)
                        backgroundContent.rounded_clip_radius = radius;

                    this.style = `border-radius: ${thisRef.settings.get_int('corner-radius')}px`;
                };
            }
        );

        // -----------------------------------------------------------------
        // Window hiding: exclude the renderer from window actor lists and tab lists.
        // -----------------------------------------------------------------

        this.overrideMethodSafely(
            Shell.Global.prototype,
            'get_window_actors',
            originalMethod => {
                const filterRendererActors = (windowActors: Meta.WindowActor[]) =>
                    windowActors.filter(
                        (actor: Meta.WindowActor) => !actor.meta_window?.title?.includes(APPLICATION_ID)
                    );

                // originalMethod may be another extension's wrapper (e.g. DING),
                // and such a wrapper can be left broken by its own
                // disable()/enable() cycles: DING restores the prototype to the
                // original it saved and clears replaceData, so a later toggle can
                // leave this wrapper calling a DING wrapper whose saved original
                // is gone — the DING wrapper then throws on every call (live
                // trace: "replaceData.old_get_window_actors is undefined" from
                // overview._onRestacked(), leaving a gray overview stuck until
                // logout). A throw must never propagate through this wrapper, so
                // failures fall back in order to the true original recorded at
                // install time (when it is not the very function that just
                // threw), then direct compositor enumeration (immune to broken
                // wrappers — see enumerateCompositorWindowActors), then the
                // last filtered result ([] before the first one).
                const getTrueOriginal = (): ShellMethod | undefined => {
                    const trueOriginal = trueOriginals.get(Shell.Global.prototype)?.get('get_window_actors');
                    return trueOriginal && trueOriginal !== originalMethod ? trueOriginal : undefined;
                };

                let brokenChainLogged = false;
                const reportBrokenChain = (err: unknown): void => {
                    if (!brokenChainLogged) {
                        brokenChainLogged = true;
                        logger.error('get_window_actors: a wrapper in the call chain failed; serving fallback results (toggle the offending extension or re-log in to clear it)', err);
                    }
                };

                const callTrueOriginal = (receiver: Shell.Global, filtered: boolean): Meta.WindowActor[] | undefined => {
                    const trueOriginal = getTrueOriginal();
                    if (!trueOriginal)
                        return undefined;
                    try {
                        const result = trueOriginal.call(receiver) as Meta.WindowActor[];
                        return filtered ? filterRendererActors(result) : result;
                    } catch {
                        return undefined;
                    }
                };

                // Re-entrancy guard: if another extension's wrapper (e.g. a
                // double-enabled DING instance that saved this wrapper as its
                // "original") calls back into this wrapper while a call is in
                // flight, we must not descend into originalMethod again — in a
                // live A→B→A cycle originalMethod *is* the other wrapper, so
                // re-entering it recurses until the stack overflows. Instead,
                // use callOriginalWithFallback, which keeps the shell alive
                // even when the chain is broken.
                let inFlight = false;
                let lastFilteredResult: Meta.WindowActor[] | undefined;

                // Fallback path used whenever originalMethod cannot be called
                // normally: a throw (broken chain) or a re-entrant call in
                // flight. `filtered` excludes renderer windows (public
                // wrapper) or keeps them (LiveWallpaper's accessor).
                const callOriginalWithFallback = (receiver: Shell.Global, filtered: boolean): Meta.WindowActor[] => {
                    const trueResult = callTrueOriginal(receiver, filtered);
                    if (trueResult)
                        return trueResult;
                    const enumerated = enumerateCompositorWindowActors();
                    if (enumerated)
                        return filtered ? filterRendererActors(enumerated) : enumerated;
                    return lastFilteredResult ?? [];
                };

                // LiveWallpaper finds its renderer windows through the
                // unfiltered list; it must not throw either, so it serves the
                // same fallback chain unfiltered (the stale filtered result
                // in its tail is harmless: it never contains the renderer).
                thisRef.getAllWindowActors = () => {
                    try {
                        return originalMethod.call(global);
                    } catch (e) {
                        reportBrokenChain(e);
                        return callOriginalWithFallback(global, false);
                    }
                };

                return function (this: Shell.Global) {
                    if (inFlight)
                        return callOriginalWithFallback(this, true);
                    inFlight = true;
                    try {
                        lastFilteredResult = filterRendererActors(originalMethod.call(this));
                        return lastFilteredResult;
                    } catch (e) {
                        reportBrokenChain(e);
                        return callOriginalWithFallback(this, true);
                    } finally {
                        inFlight = false;
                    }
                };
            }
        );

        this.overrideMethodSafely(
            Workspace.Workspace.prototype,
            '_isOverviewWindow',
            (originalMethod: (window: Meta.Window) => boolean) => {
                return function (this: Workspace.Workspace, window: Meta.Window) {
                    const isRenderer = window.title?.includes(APPLICATION_ID);
                    return isRenderer ? false : originalMethod.apply(this, [window]);
                };
            }
        );

        this.overrideMethodSafely(
            WorkspaceThumbnail.WorkspaceThumbnail.prototype,
            '_isOverviewWindow',
            (originalMethod: (window: Meta.Window) => boolean) => {
                return function (this: WorkspaceThumbnail.WorkspaceThumbnail, window: Meta.Window) {
                    const isRenderer = window.title?.includes(APPLICATION_ID);
                    return isRenderer ? false : originalMethod.apply(this, [window]);
                };
            }
        );

        this.overrideMethodSafely(
            Meta.Display.prototype,
            'get_tab_list',
            originalMethod => {
                return function (this: Meta.Display, type: Meta.TabList, workspace: Meta.Workspace | null) {
                    return originalMethod
                        .call(this, type, workspace)
                        .filter((metaWindow: Meta.Window) => !metaWindow.title?.includes(APPLICATION_ID));
                };
            }
        );

        // -----------------------------------------------------------------
        // Nautilus/app tracker workaround: the renderer window shares gnome-shell's
        // PID on Wayland, causing it to be associated with nautilus. These overrides
        // exclude the renderer from the app tracker.
        // -----------------------------------------------------------------

        this.overrideMethodSafely(
            Shell.WindowTracker.prototype,
            'get_window_app',
            originalMethod => {
                return function (this: Shell.WindowTracker, window: Meta.Window) {
                    const isRenderer = window.title?.includes(APPLICATION_ID);
                    // null! is a type lie: InjectionManager's strict return type requires
                    // App, but we intentionally return null for renderer windows.
                    return isRenderer ? null! : originalMethod.apply(this, [window]);
                };
            }
        );

        this.overrideMethodSafely(
            Shell.App.prototype,
            'get_windows',
            originalMethod => {
                return function (this: Shell.App) {
                    return originalMethod
                        .call(this)
                        .filter((metaWindow: Meta.Window) => !metaWindow.title?.includes(APPLICATION_ID));
                };
            }
        );

        this.overrideMethodSafely(
            Shell.App.prototype,
            'get_n_windows',
            _ => {
                return function (this: Shell.App) {
                    return this.get_windows().length;
                };
            }
        );

        this.overrideMethodSafely(
            Shell.AppSystem.prototype,
            'get_running',
            originalMethod => {
                return function (this: Shell.AppSystem) {
                    return originalMethod
                        .call(this)
                        .filter((app: Shell.App) => app.get_n_windows() > 0);
                };
            }
        );
    }

    activate(): void {
        if (this.isActive)
            return;
        this.isActive = true;

        this.settingsChangedIds.push(
            this.settings.connect('changed::show-on-lock-screen', () => {
                this.reloadLockScreenBackgrounds();
            })
        );

        this.reloadBackgrounds();
    }

    disable(): void {
        logger.debug('Removing overrides');
        this.isEnabled = false;
        this.isActive = false;

        for (const id of this.settingsChangedIds)
            this.settings.disconnect(id);
        this.settingsChangedIds = [];

        this.injectionManager.clear();

        // clear() can restore a broken third-party wrapper (the "original"
        // Hanabi captured at enable time). Probe the pure query once so the
        // breakage surfaces as one clear warning here instead of uncaught
        // JS ERRORs from every later call site.
        try {
            Shell.Global.prototype.get_window_actors.call(global);
        } catch (e) {
            logger.warn('get_window_actors is left broken by a third-party extension after disabling Hanabi; log out and back in (or toggle the offending extension) to clear it', e);
        }

        this.reloadBackgrounds();
        // Forget per-monitor visibility; the pause module recomputes it on the
        // next enable().
        this.hiddenMonitors.clear();
    }
}
