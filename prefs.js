import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SETTINGS_SCHEMA = 'org.gnome.shell.extensions.share-window-highlight';
const FRAME_COLOR_KEY = 'frame-color';
const FRAME_STRENGTH_KEY = 'frame-strength';

export default class ShareWindowHighlightPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings(SETTINGS_SCHEMA);

        const page = new Adw.PreferencesPage({
            title: _('Appearance'),
            icon_name: 'preferences-desktop-theme-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: _('Frame'),
            description: _('Configure the highlight frame used for shared windows.'),
        });

        const colorRow = new Adw.ActionRow({
            title: _('Frame Color'),
            subtitle: _('Choose the border color for the shared window frame.'),
        });
        const colorDialog = new Gtk.ColorDialog({
            title: _('Frame Color'),
            modal: true,
            with_alpha: true,
        });
        const colorButton = Gtk.ColorDialogButton.new(colorDialog);
        colorButton.valign = Gtk.Align.CENTER;

        const rgba = new Gdk.RGBA();
        if (!rgba.parse(settings.get_string(FRAME_COLOR_KEY)))
            rgba.parse('rgba(255, 196, 0, 1.0)');
        colorButton.set_rgba(rgba);
        colorButton.connect('notify::rgba', widget => {
            settings.set_string(FRAME_COLOR_KEY, widget.get_rgba().to_string());
        });
        colorRow.add_suffix(colorButton);
        colorRow.activatable_widget = colorButton;

        const strengthRow = Adw.SpinRow.new_with_range(1, 16, 1);
        strengthRow.title = _('Frame Strength');
        strengthRow.subtitle = _('Controls the thickness of the shared window frame.');
        settings.bind(
            FRAME_STRENGTH_KEY,
            strengthRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT);

        group.add(colorRow);
        group.add(strengthRow);
        page.add(group);

        window.add(page);
    }
}
