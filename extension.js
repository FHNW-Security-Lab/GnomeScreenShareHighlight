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

const MONITOR_RESTART_DELAY_MS = 1000;
const STARTUP_DEFER_DELAY_MS = 100;
const REFRESH_INTERVAL_MS = 100;
const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.share-window-highlight';
const FRAME_COLOR_KEY = 'frame-color';
const FRAME_STRENGTH_KEY = 'frame-strength';
const DISPLAY_CONFIG_BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_INTERFACE = 'org.gnome.Mutter.DisplayConfig';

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

        Shell.util_set_hidden_from_pick(this, true);
        this._updateStyle();
    }

    sync(metaWindow) {
        if (!metaWindow || metaWindow.minimized || !metaWindow.showing_on_its_workspace()) {
            this.hide();
            return;
        }

        const actor = metaWindow.get_compositor_private();
        if (!actor) {
            this.hide();
            return;
        }

        const parent = actor.get_parent();
        if (!parent) {
            this.hide();
            return;
        }

        if (this.get_parent() !== parent) {
            this.get_parent()?.remove_child(this);
            parent.add_child(this);
        }

        const rect = metaWindow.get_frame_rect();
        let x = Math.round(rect.x);
        let y = Math.round(rect.y);
        let width = Math.round(rect.width);
        let height = Math.round(rect.height);

        if (x === undefined || y === undefined || width === undefined || height === undefined ||
            width <= 0 || height <= 0) {
            x = Math.round(actor.x);
            y = Math.round(actor.y);
            width = Math.round(actor.width);
            height = Math.round(actor.height);
        }

        if (width <= 0 || height <= 0) {
            this.hide();
            return;
        }

        parent.set_child_above_sibling(this, actor);
        this.set_position(x, y);
        this.set_size(width, height);
        this.show();
    }

    updateStyle() {
        this._updateStyle();
    }

    syncMonitorRect(rect) {
        if (!rect || rect.width <= 0 || rect.height <= 0) {
            this.hide();
            return;
        }

        if (this.get_parent() !== Main.uiGroup) {
            this.get_parent()?.remove_child(this);
            Main.uiGroup.add_child(this);
        }

        Main.uiGroup.set_child_above_sibling(this, null);
        this.set_position(Math.round(rect.x), Math.round(rect.y));
        this.set_size(Math.round(rect.width), Math.round(rect.height));
        this.show();
    }

    destroyFrame() {
        this.get_parent()?.remove_child(this);
        this.destroy();
    }

    _updateStyle() {
        const frameColor = this._settings.get_string(FRAME_COLOR_KEY);
        const frameStrength = this._settings.get_int(FRAME_STRENGTH_KEY);
        const borderRadius = Math.max(8, frameStrength * 3);

        this._marginPx = 0;
        this.style = [
            'background-color: transparent',
            `border: ${frameStrength}px solid ${frameColor}`,
            `border-radius: ${borderRadius}px`,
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
        this._framesByWindowId = new Map();
        this._framesByMonitorConnector = new Map();
        this._monitorRectsByConnector = new Map();

        this._currentMonitorMessage = null;
        this._monitorRestartSourceId = 0;
        this._startupSourceId = 0;
        this._refreshSourceId = 0;
        this._monitorRectsRefreshInFlight = false;
        this._monitorRectsRefreshPending = false;
        this._enabled = true;

        this._settings.connectObject(
            `changed::${FRAME_COLOR_KEY}`, () => this._updateFrameStyles(),
            `changed::${FRAME_STRENGTH_KEY}`, () => this._updateFrameStyles(),
            this);
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                this._refreshMonitorRectsAsync();
            },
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
        this._clearRestartTimer();
        this._resetMonitorParser();
        this._destroyAllFrames();

        delete this._configuredWindowIdsBySession;
        delete this._configuredMonitorConnectorsBySession;
        delete this._activeWindowIdsBySession;
        delete this._activeMonitorConnectorsBySession;
        delete this._framesByWindowId;
        delete this._framesByMonitorConnector;
        delete this._monitorRectsByConnector;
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

                this._refreshMonitorRectsAsync();
                this._startMonitor();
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

    _clearRestartTimer() {
        if (!this._monitorRestartSourceId)
            return;

        GLib.source_remove(this._monitorRestartSourceId);
        this._monitorRestartSourceId = 0;
    }

    _resetMonitorParser() {
        this._currentMonitorMessage = null;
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
            if (this._currentMonitorMessage.monitorConnector)
                return;

            {
                const match = line.match(/string\s+"([^"]+)"/);
                if (!match)
                    return;

                this._currentMonitorMessage.monitorConnector = match[1];
            }
            break;
        default:
            break;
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
            awaitingWindowId: false,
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

            this._mergeConfiguredWindowIds(message.path, message.windowIds);
            break;
        case 'RecordMonitor':
            if (!message.monitorConnector)
                return;

            this._mergeConfiguredMonitorConnectors(message.path, new Set([message.monitorConnector]));
            break;
        case 'Start':
            this._activateConfiguredSession(message.path);
            break;
        case 'Stop':
        case 'Closed':
            this._clearSession(message.path);
            break;
        default:
            break;
        }
    }

    _mergeConfiguredWindowIds(sessionPath, windowIds) {
        const configuredWindowIds = this._configuredWindowIdsBySession.get(sessionPath) ?? new Set();
        for (const windowId of windowIds)
            configuredWindowIds.add(windowId);

        this._configuredWindowIdsBySession.set(sessionPath, configuredWindowIds);
    }

    _mergeConfiguredMonitorConnectors(sessionPath, monitorConnectors) {
        const configuredConnectors = this._configuredMonitorConnectorsBySession.get(sessionPath) ?? new Set();
        for (const connector of monitorConnectors)
            configuredConnectors.add(connector);

        this._configuredMonitorConnectorsBySession.set(sessionPath, configuredConnectors);
    }

    _activateConfiguredSession(sessionPath) {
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
        this._configuredWindowIdsBySession.delete(sessionPath);
        this._configuredMonitorConnectorsBySession.delete(sessionPath);
        this._activeWindowIdsBySession.delete(sessionPath);
        this._activeMonitorConnectorsBySession.delete(sessionPath);
        this._syncFrames();
    }

    _syncFrames() {
        const activeWindowIds = this._getActiveWindowIds();
        const activeMonitorConnectors = this._getActiveMonitorConnectors();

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
            if (activeMonitorConnectors.has(connector))
                continue;

            frame.destroyFrame();
            this._framesByMonitorConnector.delete(connector);
        }

        for (const connector of activeMonitorConnectors) {
            if (this._framesByMonitorConnector.has(connector))
                continue;

            this._framesByMonitorConnector.set(connector, new HighlightFrame(this._settings));
        }

        if (activeMonitorConnectors.size > 0)
            this._refreshMonitorRectsAsync();

        if (activeWindowIds.size > 0 || activeMonitorConnectors.size > 0) {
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

        for (const [windowId, frame] of this._framesByWindowId) {
            frame.sync(windowsById.get(windowId) ?? null);
        }

        for (const [connector, frame] of this._framesByMonitorConnector) {
            frame.syncMonitorRect(this._monitorRectsByConnector.get(connector) ?? null);
        }
    }

    _destroyAllFrames() {
        for (const frame of this._framesByWindowId.values())
            frame.destroyFrame();

        this._framesByWindowId.clear();

        for (const frame of this._framesByMonitorConnector.values())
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
}
