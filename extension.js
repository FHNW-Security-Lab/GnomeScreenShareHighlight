import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const MONITOR_ARGS = [
    'dbus-monitor',
    '--session',
    "path_namespace='/org/gnome/Mutter/ScreenCast'",
];
const PORTAL_MONITOR_ARGS = [
    'dbus-monitor',
    '--session',
    "interface='org.freedesktop.portal.ScreenCast'",
];

const MONITOR_RESTART_DELAY_MS = 1000;
const STARTUP_DEFER_DELAY_MS = 100;
const REFRESH_INTERVAL_MS = 100;
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.share-window-highlight';
const FRAME_COLOR_KEY = 'frame-color';
const FRAME_STRENGTH_KEY = 'frame-strength';
const DISPLAY_CONFIG_BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_INTERFACE = 'org.gnome.Mutter.DisplayConfig';
const PORTAL_BUS_NAME = 'org.freedesktop.portal.Desktop';
const PORTAL_REQUEST_INTERFACE = 'org.freedesktop.portal.Request';
const PORTAL_SESSION_INTERFACE = 'org.freedesktop.portal.Session';
const PORTAL_REQUEST_PATH = '/org/freedesktop/portal/desktop/request';
const PORTAL_SESSION_PATH = '/org/freedesktop/portal/desktop/session';
const SINGLE_MONITOR_TARGET = '__single_monitor__';
const MONITOR_FALLBACK_DELAY_MS = 350;
const DEBUG_LOGGING = false;
const SOURCE_TYPE_MONITOR = 1;
const SOURCE_TYPE_WINDOW = 2;
const DEBUG_LOG_PATH = '/tmp/share-window-highlight-debug.log';
const DEBUG_WINDOW_PATH = '/tmp/share-window-highlight-window.json';
const DEBUG_MONITOR_PATH = '/tmp/share-window-highlight-monitor.json';
const DEBUG_EVENT_PATH = '/tmp/share-window-highlight-event.json';
const DEBUG_STATE_PATH = '/tmp/share-window-highlight-state.json';

function rectFromStageBounds(parentActor, stageX, stageY, stageWidth, stageHeight) {
    const [hasTopLeft, topLeftX, topLeftY] = parentActor.transform_stage_point(stageX, stageY);
    const [hasBottomRight, bottomRightX, bottomRightY] = parentActor.transform_stage_point(
        stageX + stageWidth,
        stageY + stageHeight);

    if (!hasTopLeft || !hasBottomRight)
        return null;

    return {
        x: Math.round(topLeftX),
        y: Math.round(topLeftY),
        width: Math.round(bottomRightX - topLeftX),
        height: Math.round(bottomRightY - topLeftY),
    };
}

function rectFromActorBounds(parentActor, actor) {
    if (!actor)
        return null;

    const [stageX, stageY] = actor.get_transformed_position();
    const [stageWidth, stageHeight] = actor.get_transformed_size();

    if (stageWidth <= 0 || stageHeight <= 0)
        return null;

    return rectFromStageBounds(parentActor, stageX, stageY, stageWidth, stageHeight);
}

function rectContainsRect(outerRect, innerRect) {
    return outerRect &&
        innerRect &&
        innerRect.x >= outerRect.x &&
        innerRect.y >= outerRect.y &&
        innerRect.x + innerRect.width <= outerRect.x + outerRect.width &&
        innerRect.y + innerRect.height <= outerRect.y + outerRect.height;
}

function debugLog(message) {
    if (!DEBUG_LOGGING)
        return;

    const line = `${new Date().toISOString()} ${message}\n`;

    try {
        GLib.file_set_contents(DEBUG_LOG_PATH, line);
    } catch (error) {
        console.error(`[share-window-highlight] failed to write debug log: ${error}`);
    }
}

function debugWriteJson(path, value) {
    if (!DEBUG_LOGGING)
        return;

    try {
        GLib.file_set_contents(path, JSON.stringify(value, null, 2));
    } catch (error) {
        console.error(`[share-window-highlight] failed to write debug json ${path}: ${error}`);
    }
}

function describeActorTree(actor, depth = 0, maxDepth = 3) {
    if (!actor || depth > maxDepth)
        return null;

    const [stageX, stageY] = actor.get_transformed_position();
    const [stageWidth, stageHeight] = actor.get_transformed_size();
    const entry = {
        depth,
        name: actor.constructor?.name ?? 'unknown',
        x: Math.round(actor.x),
        y: Math.round(actor.y),
        width: Math.round(actor.width),
        height: Math.round(actor.height),
        stageX: Math.round(stageX),
        stageY: Math.round(stageY),
        stageWidth: Math.round(stageWidth),
        stageHeight: Math.round(stageHeight),
    };

    if (depth === maxDepth)
        return entry;

    const children = [];
    for (let child = actor.get_first_child(); child; child = child.get_next_sibling())
        children.push(describeActorTree(child, depth + 1, maxDepth));

    if (children.length > 0)
        entry.children = children;

    return entry;
}

const HighlightFrame = GObject.registerClass(
class HighlightFrame extends St.Widget {
    _init(settings) {
        super._init({
            reactive: false,
            visible: false,
            opacity: 255,
            style_class: 'screen-share-highlight-frame',
        });

        this._settings = settings;
        this._marginPx = 0;
        this._cornerRadius = 0;
        this._lastDebugSignature = null;
        this._disposed = false;

        Shell.util_set_hidden_from_pick(this, true);
        this._updateStyle();
    }

    sync(metaWindow) {
        if (this._disposed)
            return;

        if (!metaWindow || metaWindow.minimized || !metaWindow.showing_on_its_workspace()) {
            this.hide();
            return;
        }

        const actor = metaWindow.get_compositor_private();
        if (!actor) {
            this.hide();
            return;
        }

        const parent = actor;
        if (!parent) {
            this.hide();
            return;
        }

        if (this.get_parent() === Main.uiGroup)
            Main.uiGroup.remove_child(this);

        if (this.get_parent() !== parent) {
            this.get_parent()?.remove_child(this);
            parent.add_child(this);
        }

        this._cornerRadius = Math.max(8, this._settings.get_int(FRAME_STRENGTH_KEY) * 3);
        this._updateStyle();

        let x;
        let y;
        let width;
        let height;

        const frameRect = metaWindow.get_frame_rect();
        const surfaceActor = actor.get_first_child();
        const [actorStageX, actorStageY] = actor.get_transformed_position();

        const actorRect = {
            x: 0,
            y: 0,
            width: Math.round(actor.width),
            height: Math.round(actor.height),
        };
        const surfaceRect = rectFromActorBounds(parent, surfaceActor) ?? actorRect;
        const frameLocalRect = rectFromStageBounds(
            parent,
            frameRect.x,
            frameRect.y,
            frameRect.width,
            frameRect.height);

        // The visible border must sit on the outer compositor actor, not on Mutter's
        // inner frame rect. Otherwise Wayland/CSD windows get a permanent gap.
        let localRect = surfaceRect;

        const isFullscreen = metaWindow.fullscreen ?? metaWindow.is_fullscreen?.() ?? false;
        const isMaximized = (metaWindow.maximized_horizontally ?? false) &&
            (metaWindow.maximized_vertically ?? false);
        const fillsActor =
            localRect.x <= 1 &&
            localRect.y <= 1 &&
            localRect.width >= Math.round(actor.width) - 1 &&
            localRect.height >= Math.round(actor.height) - 1;

        x = localRect.x;
        y = localRect.y;
        width = localRect.width;
        height = localRect.height;

        if (width <= 0 || height <= 0) {
            this.hide();
            return;
        }

        if (DEBUG_LOGGING) {
            const [actorStageWidth, actorStageHeight] = actor.get_transformed_size();

            const signature = JSON.stringify({
                title: metaWindow.get_title(),
                parentName: parent.constructor?.name ?? 'unknown',
                surfaceRect,
                frameLocalRect,
                localRect,
                frameX: x,
                frameY: y,
                frameWidth: width,
                frameHeight: height,
                actorX: Math.round(actor.x),
                actorY: Math.round(actor.y),
                actorWidth: Math.round(actor.width),
                actorHeight: Math.round(actor.height),
                actorStageX: Math.round(actorStageX),
                actorStageY: Math.round(actorStageY),
                actorStageWidth: Math.round(actorStageWidth),
                actorStageHeight: Math.round(actorStageHeight),
                frameRect: {
                    x: frameRect.x,
                    y: frameRect.y,
                    width: frameRect.width,
                    height: frameRect.height,
                },
                isFullscreen,
                isMaximized,
                fillsActor,
            });

            if (signature !== this._lastDebugSignature) {
                this._lastDebugSignature = signature;
                const tree = describeActorTree(actor);
                debugWriteJson(DEBUG_WINDOW_PATH, {
                    title: metaWindow.get_title(),
                    parentName: parent.constructor?.name ?? 'unknown',
                    surfaceRect,
                    frameLocalRect,
                    localRect,
                    frameX: x,
                    frameY: y,
                    frameWidth: width,
                    frameHeight: height,
                    actorX: Math.round(actor.x),
                    actorY: Math.round(actor.y),
                    actorWidth: Math.round(actor.width),
                    actorHeight: Math.round(actor.height),
                    actorStageX: Math.round(actorStageX),
                    actorStageY: Math.round(actorStageY),
                    actorStageWidth: Math.round(actorStageWidth),
                    actorStageHeight: Math.round(actorStageHeight),
                    frameRect: {
                        x: frameRect.x,
                        y: frameRect.y,
                        width: frameRect.width,
                        height: frameRect.height,
                    },
                    isFullscreen,
                    isMaximized,
                    fillsActor,
                    tree,
                });
                debugLog(`[share-window-highlight] window-geometry ${signature} tree=${JSON.stringify(tree)}`);
            }
        }

        parent.set_child_above_sibling(this, null);
        this.set_position(x, y);
        this.set_size(width, height);
        this.show();
    }

    updateStyle() {
        if (this._disposed)
            return;

        this._updateStyle();
    }

    syncMonitorRect(rect) {
        if (this._disposed)
            return;

        if (!rect || rect.width <= 0 || rect.height <= 0) {
            this.hide();
            return;
        }

        if (this.get_parent() !== Main.uiGroup) {
            this.get_parent()?.remove_child(this);
            Main.uiGroup.add_child(this);
        }

        this._cornerRadius = 0;
        this._updateStyle();
        Main.uiGroup.set_child_above_sibling(this, null);
        this.set_position(Math.round(rect.x), Math.round(rect.y));
        this.set_size(Math.round(rect.width), Math.round(rect.height));

        if (DEBUG_LOGGING) {
            const signature = JSON.stringify({
                rect: {
                    x: Math.round(rect.x),
                    y: Math.round(rect.y),
                    width: Math.round(rect.width),
                    height: Math.round(rect.height),
                },
            });

            if (signature !== this._lastDebugSignature) {
                this._lastDebugSignature = signature;
                debugWriteJson(DEBUG_MONITOR_PATH, {
                    rect: {
                        x: Math.round(rect.x),
                        y: Math.round(rect.y),
                        width: Math.round(rect.width),
                        height: Math.round(rect.height),
                    },
                });
                debugLog(`[share-window-highlight] monitor-geometry ${signature}`);
            }
        }

        this.show();
    }

    destroyFrame() {
        if (this._disposed)
            return;

        this._disposed = true;

        try {
            this.get_parent()?.remove_child(this);
        } catch (_error) {
        }

        try {
            this.destroy();
        } catch (_error) {
        }
    }

    _updateStyle() {
        if (this._disposed)
            return;

        const frameColor = this._settings.get_string(FRAME_COLOR_KEY);
        const frameStrength = this._settings.get_int(FRAME_STRENGTH_KEY);

        this._marginPx = 0;
        this.style = [
            'background-color: transparent',
            'border: none',
            `border-radius: ${this._cornerRadius}px`,
            `box-shadow: inset 0 0 0 ${frameStrength}px ${frameColor}`,
            'box-sizing: border-box',
        ].join('; ');
    }
});

export default class ShareWindowHighlightExtension extends Extension {
    enable() {
        this._settings = this.getSettings(SETTINGS_SCHEMA);
        this._configuredWindowIdsBySession = new Map();
        this._configuredMonitorConnectorsBySession = new Map();
        this._activeWindowIdsBySession = new Map();
        this._activeMonitorConnectorsBySession = new Map();
        this._startedSessionPaths = new Set();
        this._pendingMonitorFallbackSourceIds = new Map();
        this._portalSourceTypesBySession = new Map();
        this._framesByWindowId = new Map();
        this._framesByMonitorConnector = new Map();
        this._monitorRectsByConnector = new Map();
        this._portalMonitorRectsByConnector = new Map();
        this._portalWindowIds = new Set();

        this._currentMonitorMessage = null;
        this._currentPortalMonitorMessage = null;
        this._monitorRestartSourceId = 0;
        this._portalMonitorRestartSourceId = 0;
        this._startupSourceId = 0;
        this._refreshSourceId = 0;
        this._monitorRectsRefreshInFlight = false;
        this._monitorRectsRefreshPending = false;
        this._enabled = true;
        this._portalRequestSignalId = 0;
        this._portalSessionClosedSignalId = 0;

        this._settings.connectObject(
            `changed::${FRAME_COLOR_KEY}`, () => this._updateFrameStyles(),
            `changed::${FRAME_STRENGTH_KEY}`, () => this._updateFrameStyles(),
            this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._refreshMonitorRectsAsync(),
            this);

        this._scheduleStartup();
    }

    disable() {
        this._enabled = false;
        this._settings?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);

        this._stopRefreshLoop();
        this._clearStartupTimer();
        this._stopMonitor();
        this._stopPortalMonitor();
        this._unsubscribePortalSignals();
        this._clearRestartTimer();
        this._clearPortalRestartTimer();
        this._clearPendingMonitorFallbacks();
        this._resetMonitorParser();
        this._resetPortalMonitorParser();
        this._destroyAllFrames();

        delete this._configuredWindowIdsBySession;
        delete this._configuredMonitorConnectorsBySession;
        delete this._activeWindowIdsBySession;
        delete this._activeMonitorConnectorsBySession;
        delete this._startedSessionPaths;
        delete this._pendingMonitorFallbackSourceIds;
        delete this._portalSourceTypesBySession;
        delete this._framesByWindowId;
        delete this._framesByMonitorConnector;
        delete this._monitorRectsByConnector;
        delete this._portalMonitorRectsByConnector;
        delete this._portalWindowIds;
        delete this._settings;
    }

    _scheduleStartup() {
        if (this._startupSourceId)
            return;

        this._startupSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            STARTUP_DEFER_DELAY_MS,
            () => {
                this._startupSourceId = 0;

                if (!this._enabled)
                    return GLib.SOURCE_REMOVE;

                this._subscribePortalSignals();
                this._startMonitor();
                this._startPortalMonitor();
                this._refreshMonitorRectsAsync();
                debugWriteJson(DEBUG_STATE_PATH, {
                    event: 'enable',
                    version: this.metadata.version ?? null,
                    enabledAt: new Date().toISOString(),
                });
                debugLog(`[share-window-highlight] enable version=${this.metadata.version ?? 'unknown'}`);
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(
            this._startupSourceId,
            '[share-window-highlight] deferred startup');
    }

    _clearStartupTimer() {
        if (!this._startupSourceId)
            return;

        GLib.source_remove(this._startupSourceId);
        this._startupSourceId = 0;
    }

    _startMonitor() {
        const dbusMonitor = GLib.find_program_in_path(MONITOR_ARGS[0]);
        if (!dbusMonitor) {
            console.error(`${this.metadata.uuid}: dbus-monitor was not found in PATH`);
            return;
        }

        this._stopMonitor();

        this._monitorSubprocess = Gio.Subprocess.new(
            MONITOR_ARGS,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._monitorCancellable = new Gio.Cancellable();
        this._monitorStream = new Gio.DataInputStream({
            base_stream: this._monitorSubprocess.get_stdout_pipe(),
            close_base_stream: true,
        });

        this._readMonitorLine();
    }

    _startPortalMonitor() {
        const dbusMonitor = GLib.find_program_in_path(PORTAL_MONITOR_ARGS[0]);
        if (!dbusMonitor) {
            console.error(`${this.metadata.uuid}: dbus-monitor was not found in PATH`);
            return;
        }

        this._stopPortalMonitor();

        this._portalMonitorSubprocess = Gio.Subprocess.new(
            PORTAL_MONITOR_ARGS,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        this._portalMonitorCancellable = new Gio.Cancellable();
        this._portalMonitorStream = new Gio.DataInputStream({
            base_stream: this._portalMonitorSubprocess.get_stdout_pipe(),
            close_base_stream: true,
        });

        this._readPortalMonitorLine();
    }

    _subscribePortalSignals() {
        this._portalRequestSignalId = Gio.DBus.session.signal_subscribe(
            PORTAL_BUS_NAME,
            PORTAL_REQUEST_INTERFACE,
            'Response',
            null,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _senderName, objectPath, _interfaceName, _signalName, parameters) => {
                if (!objectPath.startsWith(`${PORTAL_REQUEST_PATH}/`))
                    return;
                this._onPortalRequestResponse(objectPath, parameters);
            });

        this._portalSessionClosedSignalId = Gio.DBus.session.signal_subscribe(
            PORTAL_BUS_NAME,
            PORTAL_SESSION_INTERFACE,
            'Closed',
            null,
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _senderName, objectPath) => {
                if (!objectPath.startsWith(`${PORTAL_SESSION_PATH}/`))
                    return;

                this._clearSession(objectPath);
            });
    }

    _unsubscribePortalSignals() {
        if (this._portalRequestSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._portalRequestSignalId);
            this._portalRequestSignalId = 0;
        }

        if (this._portalSessionClosedSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._portalSessionClosedSignalId);
            this._portalSessionClosedSignalId = 0;
        }
    }

    _stopMonitor() {
        this._cancelMonitorRead();

        if (this._monitorSubprocess) {
            try {
                this._monitorSubprocess.force_exit();
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to stop dbus-monitor`, error);
            }
        }

        this._monitorStream = null;
        this._monitorSubprocess = null;
    }

    _cancelMonitorRead() {
        if (this._monitorCancellable) {
            try {
                this._monitorCancellable.cancel();
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to cancel monitor read`, error);
            }
        }

        this._monitorCancellable = null;
    }

    _stopPortalMonitor() {
        this._cancelPortalMonitorRead();

        if (this._portalMonitorSubprocess) {
            try {
                this._portalMonitorSubprocess.force_exit();
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to stop portal dbus-monitor`, error);
            }
        }

        this._portalMonitorStream = null;
        this._portalMonitorSubprocess = null;
    }

    _cancelPortalMonitorRead() {
        if (this._portalMonitorCancellable) {
            try {
                this._portalMonitorCancellable.cancel();
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to cancel portal monitor read`, error);
            }
        }

        this._portalMonitorCancellable = null;
    }

    _readMonitorLine() {
        if (!this._monitorStream || !this._monitorCancellable)
            return;

        this._monitorStream.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._monitorCancellable,
            (stream, result) => {
                let line;

                try {
                    [line] = stream.read_line_finish_utf8(result);
                } catch (error) {
                    if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`${this.metadata.uuid}: dbus-monitor read failed`, error);

                    this._maybeRestartMonitor();
                    return;
                }

                if (line === null) {
                    this._finalizeMonitorMessage();
                    this._maybeRestartMonitor();
                    return;
                }

                this._handleMonitorLine(line);
                this._readMonitorLine();
            });
    }

    _readPortalMonitorLine() {
        if (!this._portalMonitorStream || !this._portalMonitorCancellable)
            return;

        this._portalMonitorStream.read_line_async(
            GLib.PRIORITY_DEFAULT,
            this._portalMonitorCancellable,
            (stream, result) => {
                let line;

                try {
                    [line] = stream.read_line_finish_utf8(result);
                } catch (error) {
                    if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`${this.metadata.uuid}: portal dbus-monitor read failed`, error);

                    this._maybeRestartPortalMonitor();
                    return;
                }

                if (line === null) {
                    this._finalizePortalMonitorMessage();
                    this._maybeRestartPortalMonitor();
                    return;
                }

                this._handlePortalMonitorLine(line);
                this._readPortalMonitorLine();
            });
    }

    _maybeRestartMonitor() {
        if (!this._enabled || this._monitorRestartSourceId)
            return;

        this._monitorRestartSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MONITOR_RESTART_DELAY_MS,
            () => {
                this._monitorRestartSourceId = 0;

                if (this._enabled)
                    this._startMonitor();

                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(
            this._monitorRestartSourceId,
            '[share-window-highlight] restart dbus-monitor');
    }

    _maybeRestartPortalMonitor() {
        if (!this._enabled || this._portalMonitorRestartSourceId)
            return;

        this._portalMonitorRestartSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MONITOR_RESTART_DELAY_MS,
            () => {
                this._portalMonitorRestartSourceId = 0;

                if (this._enabled)
                    this._startPortalMonitor();

                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(
            this._portalMonitorRestartSourceId,
            '[share-window-highlight] restart portal dbus-monitor');
    }

    _clearRestartTimer() {
        if (!this._monitorRestartSourceId)
            return;

        GLib.source_remove(this._monitorRestartSourceId);
        this._monitorRestartSourceId = 0;
    }

    _clearPortalRestartTimer() {
        if (!this._portalMonitorRestartSourceId)
            return;

        GLib.source_remove(this._portalMonitorRestartSourceId);
        this._portalMonitorRestartSourceId = 0;
    }

    _resetMonitorParser() {
        this._currentMonitorMessage = null;
    }

    _resetPortalMonitorParser() {
        this._currentPortalMonitorMessage = null;
    }

    _handleMonitorLine(line) {
        if (line.startsWith('method call ') || line.startsWith('signal ')) {
            this._finalizeMonitorMessage();
            this._currentMonitorMessage = this._parseMonitorHeader(line);
            return;
        }

        if (!this._currentMonitorMessage)
            return;

        switch (this._currentMonitorMessage.member) {
        case 'RecordWindow':
            if (line.includes('string "window-id"')) {
                this._currentMonitorMessage.awaitingWindowId = true;
                return;
            }

            if (!this._currentMonitorMessage.awaitingWindowId)
                return;

            {
                const match = line.match(/uint64\s+(\d+)/);
                if (!match)
                    return;

                this._currentMonitorMessage.awaitingWindowId = false;
                this._currentMonitorMessage.windowIds.add(Number.parseInt(match[1], 10));
            }
            break;
        case 'RecordMonitor':
            {
                const matches = [...line.matchAll(/string\s+"([^"]+)"/g)];
                if (matches.length === 0)
                    return;

                for (const [, value] of matches)
                    this._currentMonitorMessage.monitorStrings.push(value);
            }
            break;
        default:
            break;
        }
    }

    _handlePortalMonitorLine(line) {
        if (line.startsWith('method call ') || line.startsWith('method return ') || line.startsWith('signal ')) {
            this._finalizePortalMonitorMessage();
            this._currentPortalMonitorMessage = this._parsePortalMonitorHeader(line);
            return;
        }

        if (!this._currentPortalMonitorMessage)
            return;

        if (this._currentPortalMonitorMessage.sessionPath === null) {
            const objectPathMatch = line.match(/object path "([^"]+)"/);
            if (objectPathMatch)
                this._currentPortalMonitorMessage.sessionPath = objectPathMatch[1];
        }

        if (this._currentPortalMonitorMessage.member === 'SelectSources') {
            if (line.includes('string "types"')) {
                this._currentPortalMonitorMessage.awaitingTypes = true;
                return;
            }

            if (!this._currentPortalMonitorMessage.awaitingTypes)
                return;

            const match = line.match(/uint32\s+(\d+)/);
            if (!match)
                return;

            this._currentPortalMonitorMessage.awaitingTypes = false;
            this._currentPortalMonitorMessage.sourceTypes = Number.parseInt(match[1], 10);
        }
    }

    _parseMonitorHeader(line) {
        const match = line.match(/^(method call|signal).* path=([^;]+); interface=([^;]+); member=([^\s]+)/);
        if (!match)
            return null;

        return {
            kind: match[1],
            path: match[2],
            interface: match[3],
            member: match[4],
            windowIds: new Set(),
            monitorConnector: null,
            monitorStrings: [],
            awaitingWindowId: false,
        };
    }

    _parsePortalMonitorHeader(line) {
        const match = line.match(/^(method call|method return|signal).* path=([^;]+); interface=([^;]+); member=([^\s]+)/);
        if (!match)
            return null;

        return {
            kind: match[1],
            path: match[2],
            interface: match[3],
            member: match[4],
            sessionPath: null,
            sourceTypes: 0,
            awaitingTypes: false,
        };
    }

    _finalizeMonitorMessage() {
        const message = this._currentMonitorMessage;
        this._currentMonitorMessage = null;

        if (!message)
            return;

        if (message.interface !== 'org.gnome.Mutter.ScreenCast.Session')
            return;

        switch (message.member) {
        case 'RecordWindow':
            if (message.windowIds.size === 0)
                return;

            debugWriteJson(DEBUG_EVENT_PATH, {
                type: 'record-window',
                session: message.path,
                windowIds: [...message.windowIds],
            });
            debugLog(`[share-window-highlight] record-window session=${message.path} windowIds=${JSON.stringify([...message.windowIds])}`);
            this._mergeConfiguredWindowIds(message.path, message.windowIds);
            break;
        case 'RecordMonitor':
            message.monitorConnector = this._resolveMonitorConnector(message.monitorStrings);
            if (!message.monitorConnector)
                return;

            debugWriteJson(DEBUG_EVENT_PATH, {
                type: 'record-monitor',
                session: message.path,
                monitorStrings: message.monitorStrings,
                connector: message.monitorConnector,
            });
            debugLog(`[share-window-highlight] record-monitor session=${message.path} strings=${JSON.stringify(message.monitorStrings)} connector=${message.monitorConnector}`);
            this._mergeConfiguredMonitorConnectors(message.path, new Set([message.monitorConnector]));
            break;
        case 'Start':
            debugWriteJson(DEBUG_EVENT_PATH, {
                type: 'start',
                session: message.path,
            });
            debugLog(`[share-window-highlight] session-start path=${message.path}`);
            this._startedSessionPaths.add(message.path);

            if ((this._configuredWindowIdsBySession.get(message.path)?.size ?? 0) > 0 ||
                (this._configuredMonitorConnectorsBySession.get(message.path)?.size ?? 0) > 0)
                this._activateConfiguredSession(message.path);
            else
                this._scheduleMonitorFallback(message.path);
            break;
        case 'Stop':
        case 'Closed':
            debugWriteJson(DEBUG_EVENT_PATH, {
                type: 'end',
                member: message.member,
                session: message.path,
            });
            debugLog(`[share-window-highlight] session-end member=${message.member} path=${message.path}`);
            this._clearSession(message.path);
            break;
        default:
            break;
        }
    }

    _finalizePortalMonitorMessage() {
        const message = this._currentPortalMonitorMessage;
        this._currentPortalMonitorMessage = null;

        if (!message)
            return;

        if (message.interface !== 'org.freedesktop.portal.ScreenCast')
            return;

        if (!message.sessionPath?.startsWith(PORTAL_SESSION_PATH))
            return;

        switch (message.member) {
        case 'SelectSources':
            if (message.sourceTypes === 0)
                return;

            this._portalSourceTypesBySession.set(message.sessionPath, message.sourceTypes);
            debugWriteJson(DEBUG_EVENT_PATH, {
                type: 'portal-select-sources',
                session: message.sessionPath,
                sourceTypes: message.sourceTypes,
            });
            debugLog(`[share-window-highlight] portal-select-sources session=${message.sessionPath} sourceTypes=${message.sourceTypes}`);
            break;
        case 'Start':
            this._activatePortalFallbackSession(message.sessionPath);
            break;
        default:
            break;
        }
    }

    _activatePortalFallbackSession(sessionPath) {
        const sourceTypes = this._portalSourceTypesBySession.get(sessionPath) ?? 0;
        if (sourceTypes === 0)
            return;

        const wantsWindow = (sourceTypes & SOURCE_TYPE_WINDOW) !== 0;
        const wantsMonitor = (sourceTypes & SOURCE_TYPE_MONITOR) !== 0;

        if (wantsWindow) {
            const focusedWindow = global.display.get_focus_window();
            if (focusedWindow && !focusedWindow.minimized) {
                const focusedWindowId = focusedWindow.get_id();
                this._configuredWindowIdsBySession.set(sessionPath, new Set([focusedWindowId]));
                this._configuredMonitorConnectorsBySession.delete(sessionPath);
                this._activateConfiguredSession(sessionPath);
                debugWriteJson(DEBUG_EVENT_PATH, {
                    type: 'portal-window-fallback',
                    session: sessionPath,
                    sourceTypes,
                    windowId: focusedWindowId,
                });
                debugLog(`[share-window-highlight] portal-window-fallback session=${sessionPath} sourceTypes=${sourceTypes} windowId=${focusedWindowId}`);
                return;
            }
        }

        if (wantsMonitor) {
            const connector = Main.layoutManager.monitors.length === 1
                ? SINGLE_MONITOR_TARGET
                : [...this._monitorRectsByConnector.keys()][0] ?? null;
            if (connector) {
                this._configuredMonitorConnectorsBySession.set(sessionPath, new Set([connector]));
                this._configuredWindowIdsBySession.delete(sessionPath);
                this._activateConfiguredSession(sessionPath);
                debugWriteJson(DEBUG_EVENT_PATH, {
                    type: 'portal-monitor-fallback',
                    session: sessionPath,
                    sourceTypes,
                    connector,
                });
                debugLog(`[share-window-highlight] portal-monitor-fallback session=${sessionPath} sourceTypes=${sourceTypes} connector=${connector}`);
            }
        }
    }

    _mergeConfiguredWindowIds(sessionPath, windowIds) {
        const configuredWindowIds = this._configuredWindowIdsBySession.get(sessionPath) ?? new Set();
        for (const windowId of windowIds)
            configuredWindowIds.add(windowId);

        this._configuredWindowIdsBySession.set(sessionPath, configuredWindowIds);

        if (this._startedSessionPaths.has(sessionPath)) {
            this._clearPendingMonitorFallback(sessionPath);
            this._activateConfiguredSession(sessionPath);
        }
    }

    _mergeConfiguredMonitorConnectors(sessionPath, monitorConnectors) {
        const configuredConnectors = this._configuredMonitorConnectorsBySession.get(sessionPath) ?? new Set();
        for (const connector of monitorConnectors)
            configuredConnectors.add(connector);

        this._configuredMonitorConnectorsBySession.set(sessionPath, configuredConnectors);

        if (this._startedSessionPaths.has(sessionPath)) {
            this._clearPendingMonitorFallback(sessionPath);
            this._activateConfiguredSession(sessionPath);
        }
    }

    _activateConfiguredSession(sessionPath) {
        this._startedSessionPaths.add(sessionPath);
        this._clearPendingMonitorFallback(sessionPath);

        const configuredWindowIds = this._configuredWindowIdsBySession.get(sessionPath);
        const configuredMonitorConnectors = this._configuredMonitorConnectorsBySession.get(sessionPath);

        if (configuredWindowIds?.size > 0)
            this._activeWindowIdsBySession.set(sessionPath, new Set(configuredWindowIds));
        else
            this._activeWindowIdsBySession.delete(sessionPath);

        if (configuredMonitorConnectors?.size > 0)
            this._activeMonitorConnectorsBySession.set(sessionPath, new Set(configuredMonitorConnectors));
        else
            this._activeMonitorConnectorsBySession.delete(sessionPath);

        this._syncFrames();
    }

    _clearSession(sessionPath) {
        this._startedSessionPaths.delete(sessionPath);
        this._clearPendingMonitorFallback(sessionPath);
        this._portalSourceTypesBySession.delete(sessionPath);
        this._configuredWindowIdsBySession.delete(sessionPath);
        this._configuredMonitorConnectorsBySession.delete(sessionPath);
        this._activeWindowIdsBySession.delete(sessionPath);
        this._activeMonitorConnectorsBySession.delete(sessionPath);

        if (this._startedSessionPaths.size === 0 &&
            this._activeWindowIdsBySession.size === 0 &&
            this._activeMonitorConnectorsBySession.size === 0) {
            this._portalMonitorRectsByConnector.clear();
            this._portalWindowIds.clear();
        }

        this._syncFrames();
    }

    _scheduleMonitorFallback(sessionPath) {
        if (this._pendingMonitorFallbackSourceIds.has(sessionPath))
            return;

        const sourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MONITOR_FALLBACK_DELAY_MS,
            () => {
                this._pendingMonitorFallbackSourceIds.delete(sessionPath);

                if (!this._startedSessionPaths.has(sessionPath))
                    return GLib.SOURCE_REMOVE;

                const hasWindowIds = (this._configuredWindowIdsBySession.get(sessionPath)?.size ?? 0) > 0;
                const hasMonitorConnectors = (this._configuredMonitorConnectorsBySession.get(sessionPath)?.size ?? 0) > 0;
                if (hasWindowIds || hasMonitorConnectors)
                    return GLib.SOURCE_REMOVE;

                const focusedWindow = global.display.get_focus_window();
                if (focusedWindow && !focusedWindow.minimized) {
                    const focusedWindowId = focusedWindow.get_id();
                    debugWriteJson(DEBUG_EVENT_PATH, {
                        type: 'window-fallback',
                        session: sessionPath,
                        windowId: focusedWindowId,
                    });
                    debugLog(`[share-window-highlight] window-fallback session=${sessionPath} windowId=${focusedWindowId}`);
                    this._configuredWindowIdsBySession.set(sessionPath, new Set([focusedWindowId]));
                    this._activateConfiguredSession(sessionPath);
                    return GLib.SOURCE_REMOVE;
                }

                if (Main.layoutManager.monitors.length === 1) {
                    debugWriteJson(DEBUG_EVENT_PATH, {
                        type: 'monitor-fallback',
                        session: sessionPath,
                    });
                    debugLog(`[share-window-highlight] monitor-fallback session=${sessionPath}`);
                    this._configuredMonitorConnectorsBySession.set(sessionPath, new Set([SINGLE_MONITOR_TARGET]));
                    this._activateConfiguredSession(sessionPath);
                }
                return GLib.SOURCE_REMOVE;
            });
        this._pendingMonitorFallbackSourceIds.set(sessionPath, sourceId);
        GLib.Source.set_name_by_id(
            sourceId,
            '[share-window-highlight] monitor fallback');
    }

    _clearPendingMonitorFallback(sessionPath) {
        const sourceId = this._pendingMonitorFallbackSourceIds.get(sessionPath);
        if (!sourceId)
            return;

        GLib.source_remove(sourceId);
        this._pendingMonitorFallbackSourceIds.delete(sessionPath);
    }

    _clearPendingMonitorFallbacks() {
        for (const sessionPath of this._pendingMonitorFallbackSourceIds.keys())
            this._clearPendingMonitorFallback(sessionPath);
    }

    _onPortalRequestResponse(objectPath, parameters) {
        const [response, results] = parameters.deepUnpack();
        if (response !== 0 || !results || !('streams' in results))
            return;

        for (const key of [...this._portalMonitorRectsByConnector.keys()]) {
            if (key.startsWith(`portal:${objectPath}:`) || key === 'portal:single-monitor')
                this._portalMonitorRectsByConnector.delete(key);
        }

        const streams = results.streams instanceof GLib.Variant
            ? results.streams.deepUnpack()
            : results.streams;

        let foundMonitor = false;
        let foundWindow = false;

        this._portalWindowIds.clear();

        streams.forEach(([, props], index) => {
            const unpackedProps = {};
            for (const [key, value] of Object.entries(props))
                unpackedProps[key] = value instanceof GLib.Variant ? value.deepUnpack() : value;

            const sourceType = unpackedProps.source_type ?? 0;
            if (sourceType === SOURCE_TYPE_WINDOW) {
                foundWindow = true;
                return;
            }

            if (sourceType !== SOURCE_TYPE_MONITOR)
                return;

            foundMonitor = true;
            const rect = this._rectFromPortalStream(unpackedProps);
            if (!rect)
                return;

            this._portalMonitorRectsByConnector.set(`portal:${objectPath}:${index}`, rect);
        });

        if (foundWindow) {
            this._portalMonitorRectsByConnector.clear();
            const focusedWindow = global.display.get_focus_window();
            if (focusedWindow)
                this._portalWindowIds.add(focusedWindow.get_id());
        } else if (foundMonitor && this._portalMonitorRectsByConnector.size === 0 && Main.layoutManager.monitors.length === 1) {
            this._portalMonitorRectsByConnector.set('portal:single-monitor', Main.layoutManager.monitors[0]);
        }

        this._syncFrames();
    }

    _syncFrames() {
        const activeWindowIds = this._getActiveWindowIds();
        for (const windowId of this._portalWindowIds)
            activeWindowIds.add(windowId);

        const activeMonitorConnectors = this._getActiveMonitorConnectors();
        for (const connector of this._portalMonitorRectsByConnector.keys())
            activeMonitorConnectors.add(connector);
        const showMonitorFrames = activeWindowIds.size === 0;

        debugWriteJson(DEBUG_STATE_PATH, {
            configuredWindowIdsBySession: Object.fromEntries(
                [...this._configuredWindowIdsBySession.entries()].map(([key, value]) => [key, [...value]])),
            configuredMonitorConnectorsBySession: Object.fromEntries(
                [...this._configuredMonitorConnectorsBySession.entries()].map(([key, value]) => [key, [...value]])),
            activeWindowIdsBySession: Object.fromEntries(
                [...this._activeWindowIdsBySession.entries()].map(([key, value]) => [key, [...value]])),
            activeMonitorConnectorsBySession: Object.fromEntries(
                [...this._activeMonitorConnectorsBySession.entries()].map(([key, value]) => [key, [...value]])),
            portalWindowIds: [...this._portalWindowIds],
            portalMonitorRectsByConnector: Object.fromEntries(this._portalMonitorRectsByConnector.entries()),
            activeWindowIds: [...activeWindowIds],
            activeMonitorConnectors: [...activeMonitorConnectors],
            showMonitorFrames,
            focusedWindowId: global.display.get_focus_window()?.get_id() ?? null,
        });

        for (const [windowId, frame] of this._framesByWindowId) {
            if (activeWindowIds.has(windowId))
                continue;

            frame.destroyFrame();
            this._framesByWindowId.delete(windowId);
        }

        for (const windowId of activeWindowIds) {
            if (this._framesByWindowId.has(windowId))
                continue;

            this._framesByWindowId.set(windowId, new HighlightFrame(this._settings));
        }

        for (const [connector, frame] of this._framesByMonitorConnector) {
            if (showMonitorFrames && activeMonitorConnectors.has(connector))
                continue;

            frame.destroyFrame();
            this._framesByMonitorConnector.delete(connector);
        }

        for (const connector of activeMonitorConnectors) {
            if (!showMonitorFrames)
                break;

            if (this._framesByMonitorConnector.has(connector))
                continue;

            this._framesByMonitorConnector.set(connector, new HighlightFrame(this._settings));
        }

        if (showMonitorFrames && activeMonitorConnectors.size > 0)
            this._refreshMonitorRectsAsync();

        if (activeWindowIds.size > 0 || (showMonitorFrames && activeMonitorConnectors.size > 0)) {
            this._startRefreshLoop();
            this._refreshFrames();
        } else {
            this._stopRefreshLoop();
        }
    }

    _getActiveWindowIds() {
        const activeWindowIds = new Set();

        for (const windowIds of this._activeWindowIdsBySession.values()) {
            for (const windowId of windowIds)
                activeWindowIds.add(windowId);
        }

        return activeWindowIds;
    }

    _getActiveMonitorConnectors() {
        const activeMonitorConnectors = new Set();

        for (const connectors of this._activeMonitorConnectorsBySession.values()) {
            for (const connector of connectors)
                activeMonitorConnectors.add(connector);
        }

        return activeMonitorConnectors;
    }

    _startRefreshLoop() {
        if (this._refreshSourceId)
            return;

        this._refreshSourceId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            REFRESH_INTERVAL_MS,
            () => {
                this._refreshFrames();
                return GLib.SOURCE_CONTINUE;
            });
        GLib.Source.set_name_by_id(
            this._refreshSourceId,
            '[share-window-highlight] refresh frames');
    }

    _stopRefreshLoop() {
        if (!this._refreshSourceId)
            return;

        GLib.source_remove(this._refreshSourceId);
        this._refreshSourceId = 0;
    }

    _refreshFrames() {
        const windowsById = new Map();
        for (const actor of global.get_window_actors()) {
            const metaWindow = actor.meta_window;
            if (!metaWindow)
                continue;

            windowsById.set(metaWindow.get_id(), metaWindow);
        }

        for (const [windowId, frame] of [...this._framesByWindowId.entries()]) {
            try {
                frame.sync(windowsById.get(windowId) ?? null);
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to refresh window frame`, error);
                this._framesByWindowId.delete(windowId);
            }
        }

        for (const [connector, frame] of [...this._framesByMonitorConnector.entries()]) {
            try {
                frame.syncMonitorRect(this._getMonitorRectForConnector(connector));
            } catch (error) {
                console.debug(`${this.metadata.uuid}: failed to refresh monitor frame`, error);
                this._framesByMonitorConnector.delete(connector);
            }
        }
    }

    _destroyAllFrames() {
        for (const frame of [...this._framesByWindowId.values()])
            frame.destroyFrame();

        this._framesByWindowId.clear();

        for (const frame of [...this._framesByMonitorConnector.values()])
            frame.destroyFrame();

        this._framesByMonitorConnector.clear();
    }

    _updateFrameStyles() {
        for (const frame of this._framesByWindowId.values())
            frame.updateStyle();

        for (const frame of this._framesByMonitorConnector.values())
            frame.updateStyle();

        this._refreshFrames();
    }

    _refreshMonitorRectsAsync() {
        if (!this._enabled)
            return;

        if (this._monitorRectsRefreshInFlight) {
            this._monitorRectsRefreshPending = true;
            return;
        }

        this._monitorRectsRefreshInFlight = true;

        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS_NAME,
            DISPLAY_CONFIG_OBJECT_PATH,
            DISPLAY_CONFIG_INTERFACE,
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (_connection, result) => {
                this._monitorRectsRefreshInFlight = false;

                try {
                    const variant = Gio.DBus.session.call_finish(result);
                    this._monitorRectsByConnector = this._parseMonitorRectsResult(variant);
                    this._refreshFrames();
                } catch (error) {
                    console.debug(`${this.metadata.uuid}: failed to refresh monitor rectangles`, error);
                }

                if (this._monitorRectsRefreshPending) {
                    this._monitorRectsRefreshPending = false;
                    this._refreshMonitorRectsAsync();
                }
            });
    }

    _parseMonitorRectsResult(result) {
        const monitorRectsByConnector = new Map();

        const [, monitors, logicalMonitors, properties] = result.deepUnpack();
        const currentModesByConnector = new Map();
        const layoutModeValue = properties['layout-mode'];
        const layoutMode = layoutModeValue instanceof GLib.Variant
            ? layoutModeValue.unpack()
            : layoutModeValue;

        for (const monitor of monitors) {
            const [monitorInfo, modes] = monitor;
            const [connector] = monitorInfo;

            for (const mode of modes) {
                const [, width, height, , , , modeProperties] = mode;
                const isCurrentValue = modeProperties['is-current'];
                const isCurrent = isCurrentValue instanceof GLib.Variant
                    ? isCurrentValue.unpack()
                    : isCurrentValue;

                if (!isCurrent)
                    continue;

                currentModesByConnector.set(connector, {width, height});
                break;
            }
        }

        for (const logicalMonitor of logicalMonitors) {
            const [x, y, scale, transform, , monitorInfos] = logicalMonitor;
            const [connector] = monitorInfos[0] ?? [];
            const currentMode = connector ? currentModesByConnector.get(connector) : null;
            if (!currentMode)
                continue;

            let width = currentMode.width;
            let height = currentMode.height;

            if (layoutMode === 1 && scale > 0) {
                width = Math.round(width / scale);
                height = Math.round(height / scale);
            }

            if ([1, 3, 5, 7].includes(transform))
                [width, height] = [height, width];

            const rect = {x, y, width, height};
            for (const [logicalConnector] of monitorInfos)
                monitorRectsByConnector.set(logicalConnector, rect);
        }

        return monitorRectsByConnector;
    }

    _resolveMonitorConnector(monitorStrings) {
        const knownConnectors = [...this._monitorRectsByConnector.keys()];
        for (const value of monitorStrings) {
            if (this._monitorRectsByConnector.has(value))
                return value;
        }

        if (knownConnectors.length === 1 || Main.layoutManager.monitors.length === 1)
            return SINGLE_MONITOR_TARGET;

        return monitorStrings.find(value => /^(HDMI|DP|DVI|eDP|USB-C)-/i.test(value)) ?? null;
    }

    _getMonitorRectForConnector(connector) {
        if (this._portalMonitorRectsByConnector.has(connector))
            return this._portalMonitorRectsByConnector.get(connector);

        if (connector === SINGLE_MONITOR_TARGET) {
            const monitors = Main.layoutManager.monitors;
            if (monitors.length >= 1)
                return monitors[0];
            return null;
        }

        if (this._monitorRectsByConnector.has(connector))
            return this._monitorRectsByConnector.get(connector);

        const monitors = Main.layoutManager.monitors;
        if (monitors.length === 1)
            return monitors[0];

        return null;
    }

    _rectFromPortalStream(props) {
        const position = props.position;
        const size = props.size;

        if (Array.isArray(position) && Array.isArray(size) &&
            position.length >= 2 && size.length >= 2) {
            return {
                x: Math.round(position[0]),
                y: Math.round(position[1]),
                width: Math.round(size[0]),
                height: Math.round(size[1]),
            };
        }

        if (Main.layoutManager.monitors.length === 1)
            return Main.layoutManager.monitors[0];

        return null;
    }
}
