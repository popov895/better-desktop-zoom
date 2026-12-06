'use strict';

import Clutter from 'gi://Clutter';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import { Preferences } from './lib/preferences.js';

// Fallback pointer polling interval (ms) for X11 sessions, where the cursor
// tracker does not report pointer motion. Matches the shell's own magnifier.
const POINTER_POLL_INTERVAL = 1000 / 60;

export default class extends Extension {
    constructor(metadata) {
        super(metadata);

        this._keyMagnifierEnabled = `screen-magnifier-enabled`;
        this._keyZoomFactor = `mag-factor`;
        this._keyScreenPosition = `screen-position`;
        this._keyMouseTracking = `mouse-tracking`;

        this._confined = false;
        this._cursorTracker = null;
        this._pointerPollId = 0;
        this._updateLaterId = 0;
        this._savedMouseTrackingMode = null;
        this._activeMonitorIndex = -1;
        this._activeMonitorGeometry = null;
    }

    enable() {
        this._preferences = new Preferences(this);

        this._a11ySettings = new Gio.Settings({
            schema_id: `org.gnome.desktop.a11y.applications`,
        });
        this._magnifierSettings = new Gio.Settings({
            schema_id: `org.gnome.desktop.a11y.magnifier`,
        });

        this._addKeybindings();

        global.stage.connectObject(`scroll-event`, (...[, event]) => {
            return this._handleGlobalStageScrollEvent(event);
        }, this);

        // Chain to whatever handled workspace scrolling before us (another
        // extension may have overridden it too) and put exactly that back in
        // disable().
        this._hadOwnHandleWorkspaceScroll = Object.hasOwn(Main.wm, `handleWorkspaceScroll`);
        this._originalHandleWorkspaceScroll = Main.wm.handleWorkspaceScroll;
        Main.wm.handleWorkspaceScroll = (event) => {
            return this._handleGlobalStageScrollEvent(event) || this._originalHandleWorkspaceScroll.call(Main.wm, event);
        };

        // Keep the per-monitor confinement in sync with both the magnifier
        // state and the user preference.
        this._a11ySettings.connectObject(`changed::${this._keyMagnifierEnabled}`, () => {
            this._syncConfinement();
        }, this);
        this._preferences.connectObject(`notify::confineToActiveMonitor`, () => {
            this._syncConfinement();
        }, this);
        Main.layoutManager.connectObject(`monitors-changed`, () => {
            if (this._confined) {
                // indices and geometries may all have changed
                this._activeMonitorIndex = -1;
                this._queueUpdate();
            }
        }, this);
        // The shell's magnifier reacts to these settings on its own: a new
        // tracking mode or screen position replaces ours (undoing the
        // confinement), and a new zoom factor re-centres the view without
        // clamping it to the active monitor. Re-apply after it has run.
        this._magnifierSettings.connectObject(
            `changed::${this._keyMouseTracking}`, () => this._onMagnifierSettingsChanged(true),
            `changed::${this._keyScreenPosition}`, () => this._onMagnifierSettingsChanged(false),
            `changed::${this._keyZoomFactor}`, () => this._onMagnifierSettingsChanged(false),
            this);

        this._syncConfinement();
    }

    disable() {
        this._stopConfinement();

        Main.layoutManager.disconnectObject(this);

        // Assigning the prototype's method back would leave a stale own
        // property on Main.wm; remove ours instead unless one was there.
        if (this._hadOwnHandleWorkspaceScroll) {
            Main.wm.handleWorkspaceScroll = this._originalHandleWorkspaceScroll;
        } else {
            delete Main.wm.handleWorkspaceScroll;
        }
        delete this._originalHandleWorkspaceScroll;
        delete this._hadOwnHandleWorkspaceScroll;

        global.stage.disconnectObject(this);

        this._removeKeybindings();

        this._a11ySettings.disconnectObject(this);
        this._magnifierSettings.disconnectObject(this);
        delete this._magnifierSettings;
        delete this._a11ySettings;

        this._preferences.disconnectObject(this);
        this._preferences.destroy();
        delete this._preferences;
    }

    _addKeybindings() {
        Main.wm.addKeybinding(
            this._preferences._keyZoomInShortcut,
            this._preferences._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            () => {
                this._zoomIn();
            }
        );
        Main.wm.addKeybinding(
            this._preferences._keyZoomOutShortcut,
            this._preferences._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            () => {
                this._zoomOut();
            }
        );
    }

    _removeKeybindings() {
        Main.wm.removeKeybinding(this._preferences._keyZoomInShortcut);
        Main.wm.removeKeybinding(this._preferences._keyZoomOutShortcut);
    }

    _handleGlobalStageScrollEvent(event) {
        if (this._preferences.scrollToZoom) {
            const state = event.get_state();
            if (state & Clutter.ModifierType.SUPER_MASK || state & Clutter.ModifierType.MOD4_MASK) {
                const modifierKeys = [
                    Clutter.ModifierType.CONTROL_MASK,
                    Clutter.ModifierType.MOD1_MASK,
                    Clutter.ModifierType.SHIFT_MASK,
                ];
                if (state & modifierKeys[this._preferences.scrollToZoomModifierKeys]) {
                    switch (event.get_scroll_direction()) {
                        case Clutter.ScrollDirection.UP: {
                            this._zoomIn();
                            return Clutter.EVENT_STOP;
                        }
                        case Clutter.ScrollDirection.DOWN: {
                            this._zoomOut();
                            return Clutter.EVENT_STOP;
                        }
                        case Clutter.ScrollDirection.SMOOTH: {
                            // drop this event
                            return Clutter.EVENT_STOP;
                        }
                        default:
                            break;
                    }
                }
            }
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _syncConfinement() {
        const shouldConfine = this._preferences.confineToActiveMonitor &&
            this._a11ySettings.get_boolean(this._keyMagnifierEnabled);

        if (shouldConfine && !this._confined) {
            this._startConfinement();
        } else if (!shouldConfine && this._confined) {
            this._stopConfinement();
        }
    }

    _startConfinement() {
        const zoomRegion = this._getZoomRegion();
        if (!zoomRegion) {
            return;
        }

        this._confined = true;
        this._activeMonitorIndex = -1;
        this._activeMonitorGeometry = null;

        // Take over mouse tracking. The built-in tracking modes centre the
        // region of interest relative to the whole virtual desktop
        // (global.screen_width / global.screen_height). Once the viewport is
        // confined to a single monitor that maths leaves the magnified view
        // only partially filling the monitor (a band that shifts with the
        // pointer). We drive the centre ourselves, relative to the active
        // monitor, and restore the user's mode when confinement stops.
        this._savedMouseTrackingMode = zoomRegion.getMouseTrackingMode();
        zoomRegion.setMouseTrackingMode(GDesktopEnums.MagnifierMouseTrackingMode.NONE);

        this._startPointerTracking();
        this._update();
    }

    _stopConfinement() {
        if (!this._confined) {
            return;
        }

        this._confined = false;

        this._stopPointerTracking();

        const zoomRegion = this._getZoomRegion();
        if (zoomRegion) {
            if (this._savedMouseTrackingMode !== null) {
                zoomRegion.setMouseTrackingMode(this._savedMouseTrackingMode);
            }
            // Restore the magnifier to the user's configured screen position
            // (full screen by default) so the native magnifier keeps working.
            zoomRegion.setScreenPosition(this._magnifierSettings.get_enum(this._keyScreenPosition));
        }

        this._savedMouseTrackingMode = null;
        this._activeMonitorIndex = -1;
        this._activeMonitorGeometry = null;
    }

    // Follow the pointer. On Wayland the cursor tracker reports every pointer
    // motion through `position-invalidated` (this is what the shell's own
    // magnifier uses since GNOME 51, which removed ui/pointerWatcher.js); the
    // work is coalesced into one update per frame. X11 sessions (GNOME 49 and
    // older) get no such signal, so poll there like the old PointerWatcher.
    _startPointerTracking() {
        if (!Meta.is_wayland_compositor || Meta.is_wayland_compositor()) {
            this._cursorTracker = global.backend.get_cursor_tracker();
            this._cursorTracker.connectObject(`position-invalidated`, () => {
                this._queueUpdate();
            }, this);
        } else {
            let [lastX, lastY] = global.get_pointer();
            this._pointerPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POINTER_POLL_INTERVAL, () => {
                const [x, y] = global.get_pointer();
                if (x !== lastX || y !== lastY) {
                    [lastX, lastY] = [x, y];
                    this._update();
                }
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _stopPointerTracking() {
        if (this._cursorTracker) {
            this._cursorTracker.disconnectObject(this);
            this._cursorTracker = null;
        }
        if (this._pointerPollId) {
            GLib.source_remove(this._pointerPollId);
            this._pointerPollId = 0;
        }
        if (this._updateLaterId) {
            global.compositor.get_laters().remove(this._updateLaterId);
            this._updateLaterId = 0;
        }
    }

    _queueUpdate(animate = false) {
        if (this._updateLaterId) {
            return;
        }
        this._updateLaterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._updateLaterId = 0;
            this._update(animate);
            return GLib.SOURCE_REMOVE;
        });
    }

    _onMagnifierSettingsChanged(trackingModeChanged) {
        if (!this._confined) {
            return;
        }

        // The magnifier listens to the same keys through its own GSettings
        // object, so it may not have reacted yet: remember the new mode now,
        // but re-apply our state once it has (the later runs after both).
        if (trackingModeChanged) {
            this._savedMouseTrackingMode = this._magnifierSettings.get_enum(this._keyMouseTracking);
        }
        if (this._updateLaterId) {
            global.compositor.get_laters().remove(this._updateLaterId);
            this._updateLaterId = 0;
        }
        this._updateLaterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._updateLaterId = 0;
            const zoomRegion = this._getZoomRegion();
            if (this._confined && zoomRegion) {
                zoomRegion.setMouseTrackingMode(GDesktopEnums.MagnifierMouseTrackingMode.NONE);
                // force the viewport back onto the active monitor
                this._activeMonitorIndex = -1;
                this._update(true);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _update(animate = false) {
        if (!this._confined) {
            return;
        }

        this._ensureMagViewFills();

        // jump the zoom to whichever monitor the pointer is on...
        const monitorIndex = global.display.get_current_monitor();
        if (monitorIndex >= 0 && monitorIndex !== this._activeMonitorIndex) {
            this._applyMonitorViewport(monitorIndex);
        }
        // ...and keep the region of interest within that monitor
        this._updateConfinedROI(animate);
    }

    // Work around a GNOME Shell bug: the zoom region's content group has no
    // size of its own, so its St.Bin parent gives it its preferred width,
    // which comes from the backdrop (sized to monitor 0) and the right edge
    // of the scaled clone. When the viewport is wider than monitor 0, e.g. a
    // widescreen next to a smaller laptop panel, the group is narrower than
    // the view and centred in it, leaving the sides unmagnified, and it
    // jumps to full width whenever the clone reaches the right edge. Let it
    // expand to fill the view. The shell recreates the group every time the
    // magnifier is turned on, so this is checked on every update.
    _ensureMagViewFills() {
        const group = this._getZoomRegion()?._magView?.get_child();
        if (group && !(group.x_expand && group.y_expand)) {
            group.x_expand = true;
            group.y_expand = true;
        }
    }

    _getZoomRegion() {
        return Main.magnifier?.getZoomRegions()[0] ?? null;
    }

    _applyMonitorViewport(monitorIndex) {
        const zoomRegion = this._getZoomRegion();
        const geometry = Main.layoutManager.monitors[monitorIndex];
        if (!zoomRegion || !geometry) {
            return;
        }

        this._activeMonitorIndex = monitorIndex;
        this._activeMonitorGeometry = geometry;

        zoomRegion.setViewPort({
            x: geometry.x,
            y: geometry.y,
            width: geometry.width,
            height: geometry.height,
        });
    }

    // Centre the magnified region of interest on the pointer, but relative to
    // the active monitor instead of the whole virtual desktop. This mirrors the
    // shell's own tracking modes with the monitor as the reference frame, then
    // clamps so the view never scrolls past the monitor edges.
    _updateConfinedROI(animate) {
        const zoomRegion = this._getZoomRegion();
        const monitor = this._activeMonitorGeometry;
        if (!zoomRegion || !monitor) {
            return;
        }

        const Modes = GDesktopEnums.MagnifierMouseTrackingMode;
        const mode = this._savedMouseTrackingMode;
        if (mode === Modes.NONE) {
            return;
        }

        const [px, py] = global.get_pointer();
        const [roiX, roiY, roiWidth, roiHeight] = zoomRegion.getROI();
        const [xMagFactor, yMagFactor] = zoomRegion.getMagFactor();

        let xCenter, yCenter;
        if (mode === Modes.PROPORTIONAL) {
            // Constant on-screen padding, matching the shell's proportional
            // mode; the viewport is the monitor.
            const unscaledPadding = Math.min(monitor.width, monitor.height) / 5;
            xCenter = this._proportionalCenter(px, monitor.x, monitor.width, roiWidth, unscaledPadding / xMagFactor);
            yCenter = this._proportionalCenter(py, monitor.y, monitor.height, roiHeight, unscaledPadding / yMagFactor);
        } else if (mode === Modes.CENTERED) {
            xCenter = this._clampCenter(px, monitor.x, monitor.width, roiWidth);
            yCenter = this._clampCenter(py, monitor.y, monitor.height, roiHeight);
        } else {
            // PUSH: only scroll when the pointer reaches the edge of the
            // magnified region, then drag the view along to follow it.
            xCenter = this._pushCenter(px, roiX + roiWidth / 2, monitor.x, monitor.width, roiWidth);
            yCenter = this._pushCenter(py, roiY + roiHeight / 2, monitor.y, monitor.height, roiHeight);
        }

        if (xCenter === roiX + roiWidth / 2 && yCenter === roiY + roiHeight / 2) {
            return;
        }

        if (animate) {
            // eases like the shell's own zoom change instead of jumping
            zoomRegion.scrollContentsTo(xCenter, yCenter);
        } else {
            zoomRegion.setROI({
                x: xCenter - roiWidth / 2,
                y: yCenter - roiHeight / 2,
                width: roiWidth,
                height: roiHeight,
            });
        }
    }

    // Proportional: the view moves continuously as a proportion of the pointer's
    // position within the monitor (mirrors the shell's _centerFromPointProportional
    // but with the monitor as the reference frame instead of the whole desktop).
    _proportionalCenter(pointer, monStart, monSize, roiSize, padding) {
        if (roiSize >= monSize) {
            return monStart + monSize / 2;
        }

        const half = monSize / 2;
        const proportion = (pointer - (monStart + half)) / half; // -1 .. 1
        const center = pointer - proportion * (roiSize / 2 - padding);
        return this._clampToMonitor(center, monStart, monSize, roiSize);
    }

    // Push: keep the current centre until the pointer reaches the edge of the
    // magnified region, then drag the view to follow it (mirrors the shell's
    // _centerFromPointPush), clamped so the view never leaves the monitor.
    _pushCenter(pointer, currentCenter, monStart, monSize, roiSize) {
        if (roiSize >= monSize) {
            return monStart + monSize / 2;
        }

        let center = currentCenter;
        const roiStart = center - roiSize / 2;
        const roiEnd = center + roiSize / 2;
        if (pointer < roiStart) {
            center -= roiStart - pointer;
        } else if (pointer > roiEnd) {
            center += pointer - roiEnd;
        }
        return this._clampToMonitor(center, monStart, monSize, roiSize);
    }

    // Centred: the pointer stays locked to the centre of the magnified region.
    _clampCenter(pointer, monStart, monSize, roiSize) {
        if (roiSize >= monSize) {
            return monStart + monSize / 2;
        }
        return this._clampToMonitor(pointer, monStart, monSize, roiSize);
    }

    // Never let the region of interest scroll past the edges of the monitor.
    _clampToMonitor(center, monStart, monSize, roiSize) {
        const min = monStart + roiSize / 2;
        const max = monStart + monSize - roiSize / 2;
        return Math.min(Math.max(center, min), max);
    }

    _zoomIn() {
        let zoom = 1;
        if (this._a11ySettings.get_boolean(this._keyMagnifierEnabled)) {
            zoom = Math.max(zoom, this._magnifierSettings.get_double(this._keyZoomFactor));
        }
        zoom *= this._preferences.zoomFactor;
        this._magnifierSettings.set_double(this._keyZoomFactor, zoom);

        this._a11ySettings.set_boolean(this._keyMagnifierEnabled, true);
    }

    _zoomOut() {
        if (!this._a11ySettings.get_boolean(this._keyMagnifierEnabled)) {
            return;
        }

        let zoom = this._magnifierSettings.get_double(this._keyZoomFactor);
        zoom /= this._preferences.zoomFactor;
        if (zoom <= 1) {
            this._a11ySettings.set_boolean(this._keyMagnifierEnabled, false);
        } else {
            this._magnifierSettings.set_double(this._keyZoomFactor, zoom);
        }
    }
}
