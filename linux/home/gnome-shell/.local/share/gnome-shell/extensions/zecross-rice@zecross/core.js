// Zecross Rice — barre flottante, widget d'utilisation Claude, recherche d'applis dans le dock.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import Cogl from 'gi://Cogl';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Graphene from 'gi://Graphene';
import Soup from 'gi://Soup?version=3.0';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import {getMixerControl} from 'resource:///org/gnome/shell/ui/status/volume.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const DOCK_UUID = 'ubuntu-dock@ubuntu.com';
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const REFRESH_SECONDS = 300;
const BAR_WIDTH = 260; // largeur logique des jauges du menu Claude
const MINI_WIDTH = 34; // largeur logique de la mini-jauge dans la barre

const scale = () => St.ThemeContext.get_for_stage(global.stage).scale_factor;

function severityClass(pct) {
    if (pct >= 80)
        return 'zr-high';
    if (pct >= 50)
        return 'zr-mid';
    return 'zr-low';
}

function formatRelative(iso) {
    const dt = GLib.DateTime.new_from_iso8601(iso, null);
    if (!dt)
        return '';
    const secs = Math.max(0, dt.to_unix() - GLib.DateTime.new_now_utc().to_unix());
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    return h > 0 ? `réinitialisation dans ${h} h ${String(m).padStart(2, '0')}` : `réinitialisation dans ${m} min`;
}

function formatAbsolute(iso) {
    const dt = GLib.DateTime.new_from_iso8601(iso, null);
    return dt ? `réinitialisation ${dt.to_local().format('%a %d %b à %H:%M')}` : '';
}


function openOnPrimary(dialog) {
    const ok = dialog.open();
    if (dialog._monitorConstraint)
        dialog._monitorConstraint.index = Main.layoutManager.primaryIndex;
    return ok;
}

// --------------------------------------------------------------- Claude usage

const UsageRow = GObject.registerClass(
class UsageRow extends PopupMenu.PopupBaseMenuItem {
    _init(title) {
        super._init({reactive: false, can_focus: false, style_class: 'zr-usage-row'});
        const box = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'zr-usage-box'});

        const head = new St.BoxLayout({x_expand: true});
        head.add_child(new St.Label({text: title, style_class: 'zr-usage-title', x_expand: true}));
        this._pct = new St.Label({text: '—', style_class: 'zr-usage-pct'});
        head.add_child(this._pct);

        this._track = new St.Widget({style_class: 'zr-track'}); // FixedLayout : remplissage collé à gauche
        this._fill = new St.Widget({style_class: 'zr-fill zr-low', x: 0, y: 0});
        this._track.add_child(this._fill);

        this._sub = new St.Label({text: '', style_class: 'zr-usage-sub'});

        box.add_child(head);
        box.add_child(this._track);
        box.add_child(this._sub);
        this.add_child(box);
    }

    update(pct, sub) {
        const p = Math.max(0, Math.min(100, pct));
        this._pct.text = `${Math.round(p)} %`;
        this._fill.width = Math.round((BAR_WIDTH * p) / 100 * scale());
        this._fill.visible = p > 0;
        this._fill.style_class = `zr-fill ${severityClass(p)}`;
        this._sub.text = sub;
    }
});

const ClaudeIndicator = GObject.registerClass(
class ClaudeIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Claude Usage');
        this.add_style_class_name('zr-claude-button');

        const box = new St.BoxLayout({style_class: 'zr-claude-box', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Label({text: '✳', style_class: 'zr-claude-glyph', y_align: Clutter.ActorAlign.CENTER}));
        this._miniTrack = new St.Widget({
            style_class: 'zr-mini-track',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._miniFill = new St.Widget({style_class: 'zr-mini-fill zr-low', x: 0, y: 0});
        this._miniTrack.add_child(this._miniFill);
        box.add_child(this._miniTrack);
        this._label = new St.Label({text: '…', style_class: 'zr-claude-label', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._label);
        this.add_child(box);

        this.menu.box.add_style_class_name('zr-claude-menu');
        const header = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'zr-menu-head'});
        header.add_child(new St.Label({text: 'Utilisation Claude', style_class: 'zr-menu-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        const refresh = new St.Button({
            style_class: 'zr-icon-btn', can_focus: true, y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 16}),
        });
        refresh.connect('clicked', () => this.refresh());
        header.add_child(refresh);
        this.menu.addMenuItem(header);
        this._sessionRow = new UsageRow('Session · 5 heures');
        this._weeklyRow = new UsageRow('Hebdomadaire · 7 jours');
        this.menu.addMenuItem(this._sessionRow);
        this.menu.addMenuItem(this._weeklyRow);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._status.add_style_class_name('zr-usage-status');
        this.menu.addMenuItem(this._status);

        this._http = new Soup.Session({timeout: 15, user_agent: 'zecross-rice-gnome'});
        this._cancellable = new Gio.Cancellable();
        this._lastOk = 0;

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open && Date.now() - this._lastOk > 60_000)
                this.refresh();
        });
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this.refresh();
    }

    _setStatus(text) {
        this._status.label.text = text;
    }

    _readToken() {
        const path = GLib.build_filenamev([GLib.get_home_dir(), '.claude', '.credentials.json']);
        const [, bytes] = GLib.file_get_contents(path);
        const creds = JSON.parse(new TextDecoder().decode(bytes)).claudeAiOauth;
        if (!creds?.accessToken)
            throw new Error('pas de jeton');
        return creds;
    }

    async refresh() {
        let creds;
        try {
            creds = this._readToken();
        } catch (_e) {
            this._label.text = '?';
            this._setStatus('Non connecté — lance « claude » une fois');
            return;
        }
        if (creds.expiresAt && creds.expiresAt < Date.now()) {
            this._label.text = '?';
            this._setStatus('Jeton expiré — lance « claude » pour le rafraîchir');
            return;
        }
        try {
            const msg = Soup.Message.new('GET', USAGE_URL);
            msg.request_headers.append('Authorization', `Bearer ${creds.accessToken}`);
            msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
            msg.request_headers.append('Accept', 'application/json');
            const bytes = await this._http.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable);
            if (msg.get_status() !== 200)
                throw new Error(`HTTP ${msg.get_status()}`);
            const data = JSON.parse(new TextDecoder().decode(bytes.get_data()));
            this._apply(data);
            this._lastOk = Date.now();
            this._setStatus(`Mis à jour à ${GLib.DateTime.new_now_local().format('%H:%M')}`);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            this._setStatus(`Erreur : ${e.message}`);
        }
    }

    _apply(data) {
        const five = data.five_hour ?? {};
        const week = data.seven_day ?? {};
        const p5 = five.utilization ?? 0;
        const p7 = week.utilization ?? 0;
        this._sessionRow.update(p5, five.resets_at ? formatRelative(five.resets_at) : '');
        this._weeklyRow.update(p7, week.resets_at ? formatAbsolute(week.resets_at) : '');
        this._label.text = `${Math.round(p5)}% · ${Math.round(p7)}%`;
        this._miniFill.width = Math.round((MINI_WIDTH * Math.min(100, p5)) / 100 * scale());
        this._miniFill.visible = p5 > 0;
        this._miniFill.style_class = `zr-mini-fill ${severityClass(p5)}`;
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._cancellable.cancel();
        this._http.abort();
        super.destroy();
    }
});

// --------------------------------------------------------------- App launcher

const Launcher = GObject.registerClass(
class Launcher extends ModalDialog.ModalDialog {
    _init(bin) {
        super._init({styleClass: 'zr-launcher', destroyOnClose: true});
        this._bin = bin;
        this._seq = 0;
        this._items = [];
        this._sel = 0;
        this._debounce = 0;

        this._entry = new St.Entry({
            style_class: 'zr-launcher-entry',
            hint_text: 'Rechercher une application…',
            can_focus: true,
            x_expand: true,
        });
        this._entry.set_primary_icon(new St.Icon({icon_name: 'system-search-symbolic', style_class: 'zr-launcher-entry-icon'}));
        this._results = new St.BoxLayout({vertical: true, style_class: 'zr-launcher-results'});
        this._hint = new St.Label({style_class: 'zr-launcher-hint', text: ''});

        this.contentLayout.add_child(this._entry);
        this.contentLayout.add_child(this._results);
        this.contentLayout.add_child(this._hint);

        const text = this._entry.clutter_text;
        text.connect('text-changed', () => this._schedule());
        text.connect('activate', () => this._launch(this._items[this._sel]));
        text.connect('key-press-event', (_a, ev) => this._onKey(ev));
        this.connect('button-press-event', (_a, ev) => this._onClickOutside(ev));

        this.connect('destroy', () => this._cleanup());
        this.setInitialKeyFocus(this._entry);
        this._search('');
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Tab) {
            this._select(this._sel + 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up || sym === Clutter.KEY_ISO_Left_Tab) {
            this._select(this._sel - 1);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onClickOutside(ev) {
        const [x, y] = ev.get_coords();
        const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        if (!this.dialogLayout.contains(target)) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _schedule() {
        if (this._debounce)
            GLib.source_remove(this._debounce);
        this._debounce = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            this._debounce = 0;
            this._search(this._entry.text);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _search(query) {
        const seq = ++this._seq;
        let items = [];
        try {
            const proc = Gio.Subprocess.new([this._bin, 'query', query, '--limit', '8'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const [out] = await proc.communicate_utf8_async(null, null);
            items = out.split('\n').filter(Boolean).map(l => JSON.parse(l));
        } catch (e) {
            if (seq === this._seq)
                this._hint.text = `zsearch introuvable (${this._bin})`;
            return;
        }
        if (seq !== this._seq || !this._results)
            return;
        this._render(items, query);
    }

    _render(items, query) {
        this._results.destroy_all_children();
        this._items = items;
        this._buttons = [];
        const appSys = Shell.AppSystem.get_default();
        items.forEach((item, i) => {
            const app = appSys.lookup_app(item.id);
            const btn = new St.Button({style_class: 'zr-result', can_focus: false, track_hover: true, x_expand: true});
            const row = new St.BoxLayout({style_class: 'zr-result-row', x_expand: true});
            const icon = app
                ? app.create_icon_texture(36)
                : new St.Icon({icon_name: item.icon || 'application-x-executable', icon_size: 36});
            row.add_child(icon);
            const texts = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            texts.add_child(new St.Label({text: item.name, style_class: 'zr-result-name'}));
            if (item.comment)
                texts.add_child(new St.Label({text: item.comment, style_class: 'zr-result-comment'}));
            row.add_child(texts);
            btn.set_child(row);
            btn.connect('notify::hover', () => btn.hover && this._select(i));
            btn.connect('clicked', () => this._launch(item));
            this._results.add_child(btn);
            this._buttons.push(btn);
        });
        if (items.length === 0)
            this._hint.text = query.trim() ? 'Aucune application trouvée' : 'Tape le nom d\'une appli…  (↑↓ pour naviguer, Entrée pour lancer)';
        else
            this._hint.text = '';
        this._hint.visible = this._hint.text !== '';
        this._select(0);
    }

    _select(i) {
        if (!this._buttons?.length)
            return;
        const n = this._buttons.length;
        this._sel = ((i % n) + n) % n;
        this._buttons.forEach((b, j) => {
            if (j === this._sel)
                b.add_style_pseudo_class('selected');
            else
                b.remove_style_pseudo_class('selected');
        });
    }

    _launch(item) {
        if (!item)
            return;
        const app = Shell.AppSystem.get_default().lookup_app(item.id);
        try {
            if (app) {
                app.activate();
            } else {
                Gio.DesktopAppInfo.new_from_filename(item.path)
                    ?.launch([], global.create_app_launch_context(0, -1));
            }
            Gio.Subprocess.new([this._bin, 'record', item.id], Gio.SubprocessFlags.NONE);
        } catch (e) {
            logError(e, 'zecross-rice: lancement impossible');
        }
        this.close();
    }

    _cleanup() {
        if (this._debounce)
            GLib.source_remove(this._debounce);
        this._debounce = 0;
        this._results = null;
    }
});


// ------------------------------------------------------ Sélecteur de terminaux

const TERMINAL_HINTS = ['terminal', 'kitty', 'alacritty', 'wezterm', 'foot', 'tilix', 'terminator',
    'xterm', 'konsole', 'ptyxis', 'ghostty', 'warp', 'urxvt', 'blackbox', 'console'];

function isTerminal(win) {
    const app = Shell.WindowTracker.get_default().get_window_app(win);
    const cats = app?.get_app_info?.()?.get_categories?.() ?? '';
    if (cats.split(';').includes('TerminalEmulator'))
        return true;
    const ids = [win.get_wm_class(), win.get_wm_class_instance(), win.get_gtk_application_id(), app?.get_id()]
        .filter(Boolean).map(x => x.toLowerCase());
    return ids.some(id => TERMINAL_HINTS.some(h => id.includes(h)));
}

function terminalWindows() {
    return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
        .filter(w => !w.skip_taskbar && isTerminal(w));
}


function openNewTerminal() {
    const appSys = Shell.AppSystem.get_default();
    for (const id of ['org.gnome.Terminal.desktop', 'org.gnome.Ptyxis.desktop', 'kitty.desktop',
        'Alacritty.desktop', 'org.wezfurlong.wezterm.desktop', 'com.mitchellh.ghostty.desktop']) {
        const app = appSys.lookup_app(id);
        if (app) {
            app.open_new_window(-1);
            return;
        }
    }
    try {
        GLib.spawn_command_line_async('x-terminal-emulator');
    } catch (e) {
        logError(e, 'zecross-rice: aucun terminal trouvé');
    }
}

const THUMB_W = 220;
const THUMB_H = 130;

const TerminalSwitcher = GObject.registerClass(
class TerminalSwitcher extends ModalDialog.ModalDialog {
    _init() {
        super._init({styleClass: 'zr-launcher zr-switcher', destroyOnClose: true});
        this._all = terminalWindows();
        this._sel = 0;

        const head = new St.BoxLayout({style_class: 'zr-switcher-head'});
        head.add_child(new St.Icon({icon_name: 'utilities-terminal-symbolic', style_class: 'zr-switcher-head-icon'}));
        head.add_child(new St.Label({text: `Terminaux actifs (${this._all.length})`, style_class: 'zr-switcher-title', y_align: Clutter.ActorAlign.CENTER}));
        this.contentLayout.add_child(head);

        this._entry = new St.Entry({
            style_class: 'zr-launcher-entry',
            hint_text: 'Filtrer…  (↑↓ / Super+Espace, Entrée, 1-9, Ctrl+Entrée = nouveau)',
            can_focus: true,
            x_expand: true,
        });
        this._entry.set_primary_icon(new St.Icon({icon_name: 'system-search-symbolic', style_class: 'zr-launcher-entry-icon'}));
        this.contentLayout.add_child(this._entry);

        const scroll = new St.ScrollView({style_class: 'zr-switcher-scroll', hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true});
        this._list = new St.BoxLayout({vertical: true, style_class: 'zr-launcher-results'});
        if (scroll.add_actor)
            scroll.add_actor(this._list);
        else
            scroll.set_child(this._list);
        this._scroll = scroll;
        this.contentLayout.add_child(scroll);

        this._hint = new St.Label({style_class: 'zr-launcher-hint', text: ''});
        this.contentLayout.add_child(this._hint);

        const text = this._entry.clutter_text;
        text.connect('text-changed', () => this._render());
        text.connect('activate', () => this._activate(this._shown[this._sel]));
        text.connect('key-press-event', (_a, ev) => this._onKey(ev));
        this.connect('button-press-event', (_a, ev) => {
            const [x, y] = ev.get_coords();
            if (!this.dialogLayout.contains(global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y))) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.connect('destroy', () => this._onClosed());
        this.setInitialKeyFocus(this._entry);
        this._render();
        // la fenêtre active est en tête : présélectionner la précédente, comme Alt+Tab
        if (this._shown.length > 1 && this._shown[0] !== 'NEW' && this._shown[0].has_focus())
            this._select(1);
    }

    cycle() {
        this._select(this._sel + 1);
    }

    _onKey(ev) {
        const sym = ev.get_key_symbol();
        const sup = (ev.get_state() & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK)) !== 0;
        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        const ctrl = (ev.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
        if (ctrl && (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter)) {
            this._activate('NEW');
            return Clutter.EVENT_STOP;
        }
        if (sup && sym === Clutter.KEY_space) {
            this.cycle();
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Down || sym === Clutter.KEY_Tab) {
            this._select(this._sel + 1);
            return Clutter.EVENT_STOP;
        }
        if (sym === Clutter.KEY_Up || sym === Clutter.KEY_ISO_Left_Tab) {
            this._select(this._sel - 1);
            return Clutter.EVENT_STOP;
        }
        if (this._entry.text === '' && sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
            this._activate(this._shown[sym - Clutter.KEY_1]);
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _render() {
        const q = this._entry.text.trim().toLowerCase();
        this._shown = this._all.filter(w => !w.is_override_redirect() && (w.get_title() ?? '').toLowerCase().includes(q));
        this._list.destroy_all_children();
        this._rows = [];
        const wsMgr = global.workspace_manager;
        this._shown.forEach((win, i) => {
            const btn = new St.Button({style_class: 'zr-result zr-term', can_focus: false, track_hover: true, x_expand: true});
            const row = new St.BoxLayout({style_class: 'zr-result-row', x_expand: true});

            const thumb = new St.Widget({style_class: 'zr-term-thumb', width: THUMB_W, height: THUMB_H,
                layout_manager: new Clutter.BinLayout()});
            const actor = win.get_compositor_private();
            if (actor) {
                const f = win.get_frame_rect();
                const k = Math.min(THUMB_W / f.width, THUMB_H / f.height);
                const clone = new Clutter.Clone({source: actor, x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER});
                const holder = new St.Widget({width: Math.round(f.width * k), height: Math.round(f.height * k),
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, clip_to_allocation: true});
                // décale le clone pour ignorer les ombres client (buffer > frame)
                const b = win.get_buffer_rect();
                clone.set_scale(k, k);
                clone.set_position(Math.round((b.x - f.x) * k), Math.round((b.y - f.y) * k));
                holder.add_child(clone);
                thumb.add_child(holder);
            }
            row.add_child(thumb);

            const texts = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER, x_expand: true, style_class: 'zr-term-texts'});
            const num = i < 9 ? `${i + 1}  ` : '';
            texts.add_child(new St.Label({text: `${num}${win.get_title() ?? 'Terminal'}`, style_class: 'zr-result-name'}));
            const ws = win.get_workspace();
            const parts = [];
            if (ws && wsMgr.n_workspaces > 1)
                parts.push(`Bureau ${ws.index() + 1}`);
            if (win.minimized)
                parts.push('réduit');
            if (win.has_focus())
                parts.push('actif');
            const app = Shell.WindowTracker.get_default().get_window_app(win);
            if (app)
                parts.unshift(app.get_name());
            texts.add_child(new St.Label({text: parts.join(' · '), style_class: 'zr-result-comment'}));
            row.add_child(texts);

            btn.set_child(row);
            btn.connect('notify::hover', () => btn.hover && this._select(i));
            btn.connect('clicked', () => this._activate(win));
            this._list.add_child(btn);
            this._rows.push(btn);
        });
        const noMatch = this._shown.length === 0;
        const newBtn = new St.Button({style_class: 'zr-result zr-term zr-term-new', can_focus: false, track_hover: true, x_expand: true});
        const newRow = new St.BoxLayout({style_class: 'zr-result-row', x_expand: true});
        const plus = new St.Widget({style_class: 'zr-term-thumb zr-term-plus', width: THUMB_W, height: 56,
            layout_manager: new Clutter.BinLayout()});
        plus.add_child(new St.Icon({icon_name: 'list-add-symbolic', style_class: 'zr-term-plus-icon',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
        newRow.add_child(plus);
        const newTexts = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER, x_expand: true, style_class: 'zr-term-texts'});
        newTexts.add_child(new St.Label({text: 'Nouveau terminal', style_class: 'zr-result-name'}));
        newTexts.add_child(new St.Label({text: 'Ctrl+Entrée', style_class: 'zr-result-comment'}));
        newRow.add_child(newTexts);
        newBtn.set_child(newRow);
        const newIdx = this._rows.length;
        newBtn.connect('notify::hover', () => newBtn.hover && this._select(newIdx));
        newBtn.connect('clicked', () => this._activate('NEW'));
        this._list.add_child(newBtn);
        this._rows.push(newBtn);
        this._shown.push('NEW');

        this._hint.text = this._all.length === 0 ? 'Aucun terminal ouvert'
            : noMatch ? 'Aucun terminal ne correspond' : '';
        this._hint.visible = this._hint.text !== '';
        this._select(0);
    }

    _select(i) {
        if (!this._rows?.length)
            return;
        const n = this._rows.length;
        this._sel = ((i % n) + n) % n;
        this._rows.forEach((b, j) => {
            if (j === this._sel)
                b.add_style_pseudo_class('selected');
            else
                b.remove_style_pseudo_class('selected');
        });
        const sel = this._rows[this._sel];
        const adj = this._scroll.vadjustment ?? this._scroll.get_vscroll_bar?.()?.get_adjustment();
        if (adj && sel.allocation) {
            const {y1, y2} = sel.allocation;
            if (y1 < adj.value)
                adj.value = y1;
            else if (y2 > adj.value + adj.page_size)
                adj.value = y2 - adj.page_size;
        }
    }

    _activate(win) {
        if (!win || this._chosen)
            return;
        // On agit APRÈS la fermeture complète : en se fermant, la boîte de dialogue
        // rend le focus à l'ancienne fenêtre, ce qui annulerait notre choix.
        this._chosen = win;
        this.close();
    }

    _onClosed() {
        const win = this._chosen;
        if (!win)
            return;
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (win === 'NEW') {
                openNewTerminal();
            } else if (win.get_compositor_private()) {
                const ws = win.get_workspace();
                if (ws && ws !== global.workspace_manager.get_active_workspace())
                    ws.activate_with_focus(win, global.get_current_time());
                else
                    Main.activateWindow(win, global.get_current_time());
            }
            return GLib.SOURCE_REMOVE;
        });
    }
});

// -------------------------------------------------------------- Dock button

class DockSearch {
    constructor(openLauncher) {
        this._open = openLauncher;
        this._buttons = new Set();
        this._unclipped = new Set();
        this._dm = null;
        this._dmSignal = 0;
        this._extSignal = Main.extensionManager.connect('extension-state-changed', (_m, ext) => {
            if (ext.uuid === DOCK_UUID)
                this._hook().catch(logError);
        });
        this._hook().catch(logError);
    }

    async _hook() {
        const ext = Main.extensionManager.lookup(DOCK_UUID);
        if (!ext || ext.state !== 1 /* ACTIVE */)
            return;
        // Même URI que celle chargée par GNOME Shell => même instance de module.
        const mod = await import(`${ext.dir.get_uri()}/extension.js`);
        const dm = mod.dockManager;
        if (!dm || this._destroyed)
            return;
        if (dm !== this._dm) {
            if (this._dm && this._dmSignal)
                this._dm.disconnect(this._dmSignal);
            this._dm = dm;
            this._dmSignal = dm.connect('docks-ready', () => this._addButtons());
        }
        this._addButtons();
    }

    _unclip(dock) {
        const box = dock._box;
        if (!box || box._zrUnclipped)
            return;
        box._zrUnclipped = true;
        box.set_clip = () => {}; // le dock est fixe : pas besoin de découpe, le halo peut déborder
        box.remove_clip();
        this._unclipped.add(box);
    }

    _addButtons() {
        for (const dock of this._dm?._allDocks ?? [])
            this._unclip(dock);
        for (const dock of this._dm?._allDocks ?? []) {
            const dash = dock.dash;
            if (!dash?._dashContainer || dash._zrSearch)
                continue;
            const icon = new St.Icon({icon_name: 'system-search-symbolic', style_class: 'zr-dock-search-icon'});
            const btn = new St.Button({
                style_class: 'zr-dock-search',
                can_focus: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: icon,
            });
            const resize = () => {
                icon.icon_size = Math.round((dash.iconSize ?? 48) * 0.55);
            };
            resize();
            const sizeId = dash.connect('icon-size-changed', resize);
            btn.connect('clicked', () => this._open());
            btn.connect('destroy', () => {
                this._buttons.delete(btn);
                if (dash._zrSearch === btn) {
                    delete dash._zrSearch;
                    try {
                        dash.disconnect(sizeId);
                    } catch (_e) {}
                }
            });
            dash._dashContainer.insert_child_at_index(btn, 0);
            dash._zrSearch = btn;
            this._buttons.add(btn);
        }
    }

    destroy() {
        this._destroyed = true;
        Main.extensionManager.disconnect(this._extSignal);
        if (this._dm && this._dmSignal)
            this._dm.disconnect(this._dmSignal);
        for (const b of [...this._buttons])
            b.destroy();
        this._buttons.clear();
        for (const box of this._unclipped) {
            try {
                delete box.set_clip;
                delete box._zrUnclipped;
                box.queue_relayout();
            } catch (e) {
                // boîte du dock déjà détruite (dock recréé entre-temps)
            }
        }
        this._unclipped.clear();
        this._dm = null;
    }
}


// ------------------------------------------------- Coins arrondis fenêtres

const CORNER_RADIUS = 20;
const ROUND_DECL = `
uniform vec4 bounds;   // rectangle de la fenêtre (normalisé dans la texture)
uniform vec2 tex_size; // taille de la texture en pixels
uniform float radius;
`;
const ROUND_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * tex_size;
vec4 b = bounds * vec4(tex_size, tex_size);
if (p.x >= b.x && p.x <= b.z && p.y >= b.y && p.y <= b.w) {
    vec2 c = clamp(p, b.xy + radius, b.zw - radius);
    float d = distance(p, c);
    cogl_color_out *= 1.0 - smoothstep(radius - 0.8, radius + 0.8, d);
}
`;

const RoundedCornersEffect = GObject.registerClass(
class RoundedCornersEffect extends Shell.GLSLEffect {
    _init(win) {
        super._init();
        this._win = win;
        this._boundsLoc = this.get_uniform_location('bounds');
        this._sizeLoc = this.get_uniform_location('tex_size');
        this._radiusLoc = this.get_uniform_location('radius');
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet((Shell.SnippetHook ?? Cogl.SnippetHook).FRAGMENT, ROUND_DECL, ROUND_CODE, false);
    }

    vfunc_paint_target(node, ctx) {
        const actor = this.get_actor();
        const [ok, pb] = actor ? actor.get_paint_box() : [false, null];
        if (ok) {
            // la texture de l'effet couvre la "paint box" de l'acteur (ombres incluses)
            const w = Math.max(1, pb.x2 - pb.x1);
            const h = Math.max(1, pb.y2 - pb.y1);
            const f = this._win.get_frame_rect();
            const ox = f.x - pb.x1;
            const oy = f.y - pb.y1;
            this.set_uniform_float(this._boundsLoc, 4, [ox / w, oy / h, (ox + f.width) / w, (oy + f.height) / h]);
            this.set_uniform_float(this._sizeLoc, 2, [w, h]);
            this.set_uniform_float(this._radiusLoc, 1, [CORNER_RADIUS * scale()]);
        }
        super.vfunc_paint_target(node, ctx);
    }
});

class WindowRounder {
    constructor() {
        this._windows = new Map(); // MetaWindow -> {effect, ids}
        this._createdId = global.display.connect('window-created', (_d, win) => {
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._track(win);
                return GLib.SOURCE_REMOVE;
            });
        });
        // à chaque fenêtre affichée (couvre aussi le redémarrage du shell)
        this._mapId = global.window_manager.connect('map', (_wm, actor) => this._track(actor.meta_window));
        this._scanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._scanId = 0;
            this._scan();
            return GLib.SOURCE_REMOVE;
        });
        this._scan();
    }

    _scan() {
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    _eligible(win) {
        const T = Meta.WindowType;
        if (![T.NORMAL, T.DIALOG, T.MODAL_DIALOG].includes(win.get_window_type()))
            return false;
        const wmClass = (win.get_wm_class() ?? '').toLowerCase();
        if (wmClass.includes('ding') || win.get_title?.() === 'Desktop Icons')
            return false;
        return true;
    }

    _track(win) {
        if (!win || this._windows.has(win) || !this._eligible(win))
            return;
        const actor = win.get_compositor_private();
        if (!actor)
            return;
        const effect = new RoundedCornersEffect(win);
        actor.add_effect_with_name('zr-rounded', effect);
        const update = () => {
            effect.enabled = !win.is_fullscreen();
        };
        update();
        const ids = [
            win.connect('notify::fullscreen', update),
            win.connect('unmanaged', () => this._untrack(win)),
        ];
        const data = {effect, actor, ids, actorGone: false};
        // fenêtre fermée : l'acteur est détruit avec ses effets, il ne faut plus y toucher
        actor.connect('destroy', () => {
            data.actorGone = true;
            this._untrack(win);
        });
        this._windows.set(win, data);
    }

    _untrack(win) {
        const data = this._windows.get(win);
        if (!data)
            return;
        this._windows.delete(win);
        data.ids.forEach(id => {
            try {
                win.disconnect(id);
            } catch (_e) {}
        });
        if (!data.actorGone) {
            try {
                data.actor.remove_effect(data.effect);
            } catch (_e) {}
        }
    }

    destroy() {
        global.display.disconnect(this._createdId);
        global.window_manager.disconnect(this._mapId);
        if (this._scanId)
            GLib.source_remove(this._scanId);
        for (const win of [...this._windows.keys()])
            this._untrack(win);
    }
}

// --------------------------------------------- Espace bas pour maximisées

const BOTTOM_GAP = 8;
const RIGHT_GAP = 8;

// GNOME 50 a supprimé le paramètre affectsInputRegion (c'est `reactive` qui compte désormais)
const SHELL_MAJOR = parseInt(Config.PACKAGE_VERSION.split('.')[0]);
function addGapChrome(actor) {
    const params = {affectsStruts: true, trackFullscreen: true};
    if (SHELL_MAJOR < 50)
        params.affectsInputRegion = false;
    Main.layoutManager.addChrome(actor, params);
}

class BottomGap {
    constructor() {
        this._actors = [];
        this._monId = Main.layoutManager.connect('monitors-changed', () => this._build());
        this._build();
    }

    _build() {
        this._clear();
        const m = Main.layoutManager.primaryMonitor;
        if (m) {
            const a = new St.Widget({
                reactive: false,
                x: m.x,
                y: m.y + m.height - BOTTOM_GAP,
                width: m.width,
                height: BOTTOM_GAP,
            });
            addGapChrome(a);
            this._actors.push(a);
            const r = new St.Widget({
                reactive: false,
                x: m.x + m.width - RIGHT_GAP,
                y: m.y,
                width: RIGHT_GAP,
                height: m.height,
            });
            addGapChrome(r);
            this._actors.push(r);
        }
    }

    _clear() {
        for (const a of this._actors) {
            Main.layoutManager.removeChrome(a);
            a.destroy();
        }
        this._actors = [];
    }

    destroy() {
        Main.layoutManager.disconnect(this._monId);
        this._clear();
    }
}


// ------------------------------------- Applis de la roue sur l'écran de la roue

const LAUNCH_WINDOW_MS = 20000; // délai max pour qu'une appli lancée ouvre sa fenêtre

class LaunchPlacer {
    constructor() {
        const dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zecross-launch']);
        GLib.mkdir_with_parents(dir, 0o700);
        this._file = Gio.File.new_for_path(`${dir}/launch.json`);
        this._pending = null;
        this._timeouts = new Set();
        this._dirMon = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._dirMonId = this._dirMon.connect('changed', (_m, file, other) => {
            if ((other ?? file)?.get_basename() === 'launch.json')
                this._readPending();
        });
        this._createdId = global.display.connect('window-created', (_d, win) => this._onNewWindow(win));
        this._focusId = global.display.connect('notify::focus-window', () => {
            const win = global.display.focus_window;
            if (win && this._matches(win))
                this._place(win);
        });
    }

    _later(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    _readPending() {
        try {
            const [, bytes] = this._file.load_contents(null);
            const d = JSON.parse(new TextDecoder().decode(bytes));
            if (d.x === null || d.y === null || Date.now() - d.t > 5000)
                return;
            const rect = new Mtk.Rectangle({x: d.x, y: d.y, width: 1, height: 1});
            this._pending = {
                id: d.id,
                monitor: global.display.get_monitor_index_for_rect(rect),
                since: Date.now(),
            };
            // appli déjà ouverte : sa fenêtre existante est activée, on la ramène
            this._later(400, () => {
                const win = global.display.focus_window;
                if (win && this._matches(win))
                    this._place(win);
            });
        } catch (_e) {}
    }

    _active() {
        if (this._pending && Date.now() - this._pending.since > LAUNCH_WINDOW_MS)
            this._pending = null;
        return this._pending;
    }

    _matches(win, allowUnknown = false) {
        const p = this._active();
        if (!p || win.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        const app = Shell.WindowTracker.get_default().get_window_app(win);
        const id = app?.get_id() ?? '';
        if (id === p.id)
            return true;
        // appli mal reconnue par GNOME (AppImage…) : fenêtre neuve juste après le lancement
        return allowUnknown && (!id || id.startsWith('window:'));
    }

    _onNewWindow(win) {
        if (!this._active())
            return;
        // GNOME associe la fenêtre à son appli juste après sa création : on retente un peu
        let tries = 0;
        const check = () => {
            if (!this._active() || win.get_compositor_private() === null && tries > 0)
                return;
            if (this._matches(win, tries >= 3)) {
                this._place(win);
                return;
            }
            if (++tries < 6)
                this._later(150, check);
        };
        this._later(50, check);
    }

    _place(win) {
        const p = this._active();
        if (!p)
            return;
        if (p.monitor >= 0 && win.get_monitor() !== p.monitor)
            win.move_to_monitor(p.monitor);
        this._pending = null;
    }

    destroy() {
        global.display.disconnect(this._createdId);
        global.display.disconnect(this._focusId);
        this._dirMon.disconnect(this._dirMonId);
        this._dirMon.cancel();
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
    }
}


// ------------------------------------------------------ Barre en îlots

// Chaque îlot est un fond « verre » posé derrière un groupe d'éléments de la barre,
// recalculé quand leur taille change (les zones GNOME, elles, font toute la largeur).
class PanelIslands {
    constructor() {
        this._islands = new Map();
        this._signals = [];
        this._childSignals = new Map();
        this._laterId = 0;
        const panel = Main.panel;
        this._boxes = [panel._leftBox, panel._centerBox, panel._rightBox];
        for (const name of ['left', 'discord', 'scroll', 'center', 'claude', 'system']) {
            const w = new St.Widget({style_class: `zr-island zr-island-${name}`, reactive: false, visible: false});
            Main.layoutManager.uiGroup.insert_child_below(w, Main.layoutManager.panelBox);
            this._islands.set(name, w);
        }
        const watch = (obj, sig) => this._signals.push([obj, obj.connect(sig, () => this._queue())]);
        watch(panel, 'notify::allocation');
        watch(Main.layoutManager.panelBox, 'notify::visible');
        watch(Main.layoutManager.panelBox, 'notify::allocation');
        watch(Main.overview, 'showing');
        watch(Main.overview, 'hidden');
        for (const box of this._boxes) {
            watch(box, 'notify::allocation');
            this._signals.push([box, box.connect('child-added', (_b, c) => this._watchChild(c))]);
            this._signals.push([box, box.connect('child-removed', (_b, c) => this._unwatchChild(c))]);
            box.get_children().forEach(c => this._watchChild(c));
        }
        this._queue();
    }

    _watchChild(c) {
        if (this._childSignals.has(c))
            return;
        this._childSignals.set(c, [
            c.connect('notify::allocation', () => this._queue()),
            c.connect('notify::visible', () => this._queue()),
        ]);
        this._queue();
    }

    _unwatchChild(c) {
        (this._childSignals.get(c) ?? []).forEach(id => c.disconnect(id));
        this._childSignals.delete(c);
        this._queue();
    }

    _queue() {
        if (this._laterId)
            return;
        this._laterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _extents(children) {
        let x1 = Infinity, x2 = -Infinity;
        for (const c of children) {
            if (!c.visible || c.width === 0)
                continue;
            const r = c.get_transformed_extents();
            x1 = Math.min(x1, r.get_x());
            x2 = Math.max(x2, r.get_x() + r.get_width());
        }
        return x1 < x2 ? [x1, x2] : null;
    }

    _update() {
        const panel = Main.panel;
        const shown = Main.layoutManager.panelBox.visible && panel.visible;
        const claudeBtn = panel.statusArea['zr-claude'];
        const claude = claudeBtn?.container;
        const right = panel._rightBox.get_children();
        const discordBtn = panel.statusArea['zr-discord'];
        const scrollBtn = panel.statusArea['zr-scroll'];
        const groups = {
            left: panel._leftBox.get_children().filter(c => c !== discordBtn?.container && c !== scrollBtn?.container),
            discord: discordBtn ? [discordBtn] : [],
            scroll: scrollBtn ? [scrollBtn] : [],
            center: panel._centerBox.get_children(),
            // le bouton (sans sa marge) : la marge CSS crée l'espace entre les deux îlots de droite
            claude: claudeBtn ? [claudeBtn] : [],
            system: right.filter(c => c !== claude),
        };
        const pr = panel.get_transformed_extents();
        const pad = 4 * scale();
        for (const [name, w] of this._islands) {
            const ext = shown ? this._extents(groups[name]) : null;
            if (!ext) {
                w.hide();
                continue;
            }
            w.set_position(Math.round(ext[0] - pad), Math.round(pr.get_y()));
            w.set_size(Math.round(ext[1] - ext[0] + 2 * pad), Math.round(pr.get_height()));
            w.show();
        }
    }

    destroy() {
        if (this._laterId)
            global.compositor.get_laters().remove(this._laterId);
        this._signals.forEach(([o, id]) => o.disconnect(id));
        for (const c of [...this._childSignals.keys()])
            this._unwatchChild(c);
        for (const w of this._islands.values())
            w.destroy();
        this._islands.clear();
    }
}

// --------------------------------------------------------- Widget Spotify

const SPOTIFY_BUS = 'org.mpris.MediaPlayer2.spotify';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER = 'org.mpris.MediaPlayer2.Player';

const SpotifyIndicator = GObject.registerClass(
class SpotifyIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Spotify');
        this.add_style_class_name('zr-spotify-button');
        this.visible = false;

        const box = new St.BoxLayout({style_class: 'zr-spotify-box', y_align: Clutter.ActorAlign.CENTER});
        this._stateIcon = new St.Icon({icon_name: 'media-playback-start-symbolic', style_class: 'zr-spotify-state'});
        this._label = new St.Label({text: '', style_class: 'zr-spotify-label', y_align: Clutter.ActorAlign.CENTER});
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(new St.Icon({icon_name: 'spotify-client', style_class: 'zr-spotify-logo', fallback_icon_name: 'audio-x-generic-symbolic'}));
        box.add_child(this._stateIcon);
        box.add_child(this._label);
        this.add_child(box);

        // ---- menu
        this.menu.box.add_style_class_name('zr-spotify-menu');
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const col = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'zr-sp-col'});

        const top = new St.BoxLayout({style_class: 'zr-sp-top'});
        this._cover = new St.Icon({icon_size: 96, style_class: 'zr-sp-cover', icon_name: 'audio-x-generic-symbolic'});
        top.add_child(this._cover);
        const texts = new St.BoxLayout({vertical: true, y_align: Clutter.ActorAlign.CENTER, x_expand: true, style_class: 'zr-sp-texts'});
        this._title = new St.Label({style_class: 'zr-sp-title', text: ''});
        this._artist = new St.Label({style_class: 'zr-sp-artist', text: ''});
        this._context = new St.Label({style_class: 'zr-sp-context', text: ''});
        for (const l of [this._title, this._artist, this._context]) {
            l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            texts.add_child(l);
        }
        top.add_child(texts);

        // gauche : pochette + titres + boutons ; droite : volume vertical ; bas : progression
        const main = new St.BoxLayout({style_class: 'zr-sp-main', x_expand: true});
        const left = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'zr-sp-left'});
        left.add_child(top);

        const controls = new St.BoxLayout({style_class: 'zr-sp-controls', x_align: Clutter.ActorAlign.CENTER});
        const mk = (icon, method, cls = '') => {
            const b = new St.Button({style_class: `zr-sp-btn ${cls}`, can_focus: true,
                child: new St.Icon({icon_name: icon, style_class: 'zr-sp-btn-icon'})});
            b.connect('clicked', () => this._call(method));
            controls.add_child(b);
            return b;
        };
        mk('media-skip-backward-symbolic', 'Previous');
        this._playBtn = mk('media-playback-start-symbolic', 'PlayPause', 'zr-sp-play');
        mk('media-skip-forward-symbolic', 'Next');
        left.add_child(controls);
        main.add_child(left);

        // volume vertical : un Slider GNOME (horizontal) tourné de -90° dans un cadre fixe
        const VOL_LEN = 128, VOL_THICK = 26;
        const vol = new St.BoxLayout({vertical: true, style_class: 'zr-sp-volume', y_align: Clutter.ActorAlign.CENTER});
        this._volLabel = new St.Label({style_class: 'zr-sp-vol-label', text: '', x_align: Clutter.ActorAlign.CENTER});
        this._volIcon = new St.Icon({icon_name: 'audio-volume-medium-symbolic', style_class: 'zr-sp-vol-icon', x_align: Clutter.ActorAlign.CENTER});
        const frame = new St.Widget({layout_manager: new Clutter.FixedLayout(), width: VOL_THICK, height: VOL_LEN,
            x_align: Clutter.ActorAlign.CENTER});
        this._slider = new Slider.Slider(0.5);
        this._slider.add_style_class_name('zr-sp-slider');
        this._slider.set_size(VOL_LEN, VOL_THICK);
        this._slider.set_pivot_point(0.5, 0.5);
        this._slider.rotation_angle_z = -90;
        this._slider.set_position((VOL_THICK - VOL_LEN) / 2, (VOL_LEN - VOL_THICK) / 2);
        frame.add_child(this._slider);
        vol.add_child(this._volLabel);
        vol.add_child(frame);
        vol.add_child(this._volIcon);
        main.add_child(vol);
        col.add_child(main);

        // progression : temps écoulé — barre (cliquer / glisser = avancer, reculer) — durée
        const prog = new St.BoxLayout({style_class: 'zr-sp-progress', x_expand: true});
        this._posLabel = new St.Label({style_class: 'zr-sp-time', text: '0:00', y_align: Clutter.ActorAlign.CENTER});
        this._lenLabel = new St.Label({style_class: 'zr-sp-time', text: '0:00', y_align: Clutter.ActorAlign.CENTER});
        this._progress = new Slider.Slider(0);
        this._progress.x_expand = true;
        this._progress.add_style_class_name('zr-sp-slider');
        this._progress.add_style_class_name('zr-sp-seek');
        prog.add_child(this._posLabel);
        prog.add_child(this._progress);
        prog.add_child(this._lenLabel);
        col.add_child(prog);
        this._seekDragging = false;
        this._progress.connect('drag-begin', () => {
            this._seekDragging = true;
        });
        this._progress.connect('drag-end', () => {
            this._seekDragging = false;
            this._seekTo(this._progress.value);
        });
        this._progressId = this._progress.connect('notify::value', () => {
            this._posLabel.text = this._fmt(this._progress.value * (this._length ?? 0));
            if (!this._seekDragging)
                this._seekSoon();
        });

        item.add_child(col);
        this.menu.addMenuItem(item);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Ouvrir Spotify', () => this._raise());

        // ---- volume (flux audio de Spotify, sinon volume général)
        this._mixer = getMixerControl();
        this._sliderId = this._slider.connect('notify::value', () => this._setVolume());
        this._mixerIds = [
            this._mixer.connect('stream-added', () => this._syncVolume()),
            this._mixer.connect('stream-removed', () => this._syncVolume()),
        ];
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._syncVolume();
                this._update();
                this._pollPosition();
                this._posTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                    this._pollPosition();
                    return GLib.SOURCE_CONTINUE;
                });
            } else if (this._posTimer) {
                GLib.source_remove(this._posTimer);
                this._posTimer = 0;
            }
        });

        // ---- MPRIS
        this._proxy = null;
        this._watchId = Gio.bus_watch_name(Gio.BusType.SESSION, SPOTIFY_BUS, Gio.BusNameWatcherFlags.NONE,
            () => this._connect(), () => this._disconnect());
    }

    _connect() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            SPOTIFY_BUS, MPRIS_PATH, MPRIS_PLAYER, null, (_o, res) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    return;
                }
                this._propsId = this._proxy.connect('g-properties-changed', () => this._update());
                this._update();
            });
    }

    _disconnect() {
        if (this._proxy && this._propsId)
            this._proxy.disconnect(this._propsId);
        this._proxy = null;
        this._propsId = 0;
        this.visible = false;
        this.menu.close();
    }

    _call(method) {
        this._proxy?.call(method, null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _raise() {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES, null,
            SPOTIFY_BUS, MPRIS_PATH, 'org.mpris.MediaPlayer2', null, (_o, res) => {
                try {
                    Gio.DBusProxy.new_for_bus_finish(res).call('Raise', null, Gio.DBusCallFlags.NONE, -1, null, null);
                } catch (_e) {}
            });
    }

    _readContext() {
        try {
            const path = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zecross-launch', 'spotify-context.json']);
            const [, bytes] = GLib.file_get_contents(path);
            const c = JSON.parse(new TextDecoder().decode(bytes));
            if (Date.now() / 1000 - c.t < 12 * 3600)
                return c.name;
        } catch (_e) {}
        return null;
    }

    _update() {
        if (!this._proxy)
            return;
        const md = this._proxy.get_cached_property('Metadata')?.recursiveUnpack() ?? {};
        const status = this._proxy.get_cached_property('PlaybackStatus')?.unpack() ?? 'Stopped';
        const title = md['xesam:title'] ?? '';
        const artist = (md['xesam:artist'] ?? []).join(', ');
        this.visible = title !== '';
        const playing = status === 'Playing';
        const icon = playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._stateIcon.icon_name = playing ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        this._playBtn.child.icon_name = icon;
        this._label.text = artist ? `${title} — ${artist}` : title;
        this._title.text = title;
        this._artist.text = artist;
        const ctx = this._readContext();
        this._context.text = ctx ? `dans « ${ctx} »` : (md['xesam:album'] ? `album « ${md['xesam:album']} »` : '');
        this._length = Number(md['mpris:length'] ?? 0);
        const tid = md['mpris:trackid'];
        this._trackId = tid && GLib.Variant.is_object_path(tid) ? tid : null;
        this._lenLabel.text = this._fmt(this._length);
        const art = md['mpris:artUrl'];
        if (art && art !== this._artUrl) {
            this._artUrl = art;
            this._cover.gicon = new Gio.FileIcon({file: Gio.File.new_for_uri(art)});
        }
    }

    _fmt(us) {
        const t = Math.max(0, Math.round(us / 1e6));
        return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
    }

    // Spotify n'émet pas « Position » : on la lit chaque seconde quand la carte est ouverte
    _pollPosition() {
        if (!this._proxy || this._seekDragging || this._seekTimer)
            return;
        this._proxy.call('org.freedesktop.DBus.Properties.Get', new GLib.Variant('(ss)', [MPRIS_PLAYER, 'Position']),
            Gio.DBusCallFlags.NONE, 1000, null, (proxy, res) => {
                let pos;
                try {
                    pos = Number(proxy.call_finish(res).deepUnpack()[0].deepUnpack());
                } catch (_e) {
                    return;
                }
                if (this._seekDragging || this._seekTimer || !this._length)
                    return;
                this._progress.block_signal_handler(this._progressId);
                this._progress.value = Math.min(1, pos / this._length);
                this._progress.unblock_signal_handler(this._progressId);
                this._posLabel.text = this._fmt(pos);
            });
    }

    _seekSoon() {
        if (this._seekTimer)
            GLib.source_remove(this._seekTimer);
        this._seekTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._seekTimer = 0;
            this._seekTo(this._progress.value);
            return GLib.SOURCE_REMOVE;
        });
    }

    _seekTo(fraction) {
        if (!this._proxy || !this._length || !this._trackId)
            return;
        const pos = Math.round(fraction * this._length);
        this._proxy.call('SetPosition', new GLib.Variant('(ox)', [this._trackId, pos]),
            Gio.DBusCallFlags.NONE, -1, null, null);
    }

    _spotifyStream() {
        return this._mixer.get_sink_inputs().find(s => {
            const ids = [s.get_application_id?.(), s.get_name?.(), s.get_description?.()];
            return ids.some(x => (x ?? '').toLowerCase().includes('spotify'));
        }) ?? null;
    }

    _syncVolume() {
        const stream = this._spotifyStream() ?? this._mixer.get_default_sink();
        this._stream = stream;
        if (!stream)
            return;
        const v = Math.min(1, stream.volume / this._mixer.get_vol_max_norm());
        this._slider.block_signal_handler(this._sliderId);
        this._slider.value = v;
        this._slider.unblock_signal_handler(this._sliderId);
        this._volLabel.text = `${Math.round(v * 100)} %`;
        this._volIcon.icon_name = v === 0 ? 'audio-volume-muted-symbolic'
            : v < 0.34 ? 'audio-volume-low-symbolic' : v < 0.67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
    }

    _setVolume() {
        const stream = this._stream ?? this._spotifyStream() ?? this._mixer.get_default_sink();
        if (!stream)
            return;
        const v = this._slider.value;
        stream.volume = v * this._mixer.get_vol_max_norm();
        if (stream.is_muted && v > 0)
            stream.change_is_muted(false);
        stream.push_volume();
        this._volLabel.text = `${Math.round(v * 100)} %`;
    }

    destroy() {
        if (this._posTimer)
            GLib.source_remove(this._posTimer);
        if (this._seekTimer)
            GLib.source_remove(this._seekTimer);
        if (this._watchId)
            Gio.bus_unwatch_name(this._watchId);
        this._watchId = 0;
        this._mixerIds.forEach(id => this._mixer.disconnect(id));
        this._disconnect();
        super.destroy();
    }
});


// --------------------------------------------------------- Îlot Discord (vocaux)

// Ligne de menu cliquable qui NE ferme PAS le menu (déplier un vocal, ami, épingle).
// Les clics passent par PopupBaseMenuItem (fiable), pas par un bouton imbriqué.
const DcToggleItem = GObject.registerClass(
class DcToggleItem extends PopupMenu.PopupBaseMenuItem {
    activate(_event) {
        this._onToggle?.();
    }
});

// Le RPC Discord est géré par le script multiplateforme ~/.local/bin/zdiscord (mode « daemon ») :
// il écrit une ligne JSON par changement et lit nos commandes sur stdin.
const DiscordIndicator = GObject.registerClass(
class DiscordIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Discord');
        this.add_style_class_name('zr-discord-button');
        this._state = {ok: false, reason: 'offline'};

        const box = new St.BoxLayout({style_class: 'zr-discord-box', y_align: Clutter.ActorAlign.CENTER});
        this._logo = new St.Icon({icon_name: 'discord', fallback_icon_name: 'call-start-symbolic', style_class: 'zr-discord-logo'});
        this._me = new St.Bin({style_class: 'zr-dc-me', width: 22, height: 22, visible: false, y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._logo);
        box.add_child(this._me);
        this._chanLabel = new St.Label({style_class: 'zr-discord-chan', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._chanLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._avatars = new St.BoxLayout({style_class: 'zr-discord-avatars', y_align: Clutter.ActorAlign.CENTER});
        this._selfIcons = new St.BoxLayout({style_class: 'zr-discord-self', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._chanLabel);
        box.add_child(this._avatars);
        box.add_child(this._selfIcons);
        this.add_child(box);

        // ---- menu
        this.menu.box.add_style_class_name('zr-discord-menu');
        this._header = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._header.add_style_class_name('zr-dc-header');
        this.menu.addMenuItem(this._header);
        this._membersSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._membersSection);

        const ctrlItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const ctrls = new St.BoxLayout({style_class: 'zr-dc-controls', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        const mk = (icon, label, cmd, cls = '') => {
            const b = new St.Button({style_class: `zr-dc-btn ${cls}`, can_focus: true, toggle_mode: false});
            const inner = new St.BoxLayout({vertical: true, style_class: 'zr-dc-btn-box'});
            const ic = new St.Icon({icon_name: icon, style_class: 'zr-dc-btn-icon', x_align: Clutter.ActorAlign.CENTER});
            inner.add_child(ic);
            inner.add_child(new St.Label({text: label, style_class: 'zr-dc-btn-label', x_align: Clutter.ActorAlign.CENTER}));
            b.set_child(inner);
            b._icon = ic;
            b.connect('clicked', () => this._send({cmd}));
            ctrls.add_child(b);
            return b;
        };
        this._muteBtn = mk('microphone-sensitivity-high-symbolic', 'Micro', 'mute');
        this._deafBtn = mk('audio-headphones-symbolic', 'Casque', 'deaf');
        this._leaveBtn = mk('call-stop-symbolic', 'Quitter', 'disconnect', 'zr-dc-leave');
        ctrlItem.add_child(ctrls);
        this.menu.addMenuItem(ctrlItem);

        // épingler le vocal où je suis (le menu reste ouvert)
        this._pinCurrent = new DcToggleItem({style_class: 'zr-dc-pin-current'});
        this._pinCurrentLabel = new St.Label({text: '', style_class: 'zr-dc-action-label', y_align: Clutter.ActorAlign.CENTER});
        this._pinCurrent.add_child(new St.Icon({icon_name: 'view-pin-symbolic', style_class: 'zr-dc-action-icon', y_align: Clutter.ActorAlign.CENTER}));
        this._pinCurrent.add_child(this._pinCurrentLabel);
        this._pinCurrent._onToggle = () => {
            const ch = this._state.channel;
            if (!ch)
                return;
            ch.pinned = !ch.pinned;
            this._pinCurrentLabel.text = ch.pinned ? 'Désépingler ce vocal' : 'Épingler ce vocal';
            this._send({cmd: 'pin', id: ch.id, name: ch.name, on: ch.pinned});
        };
        this.menu.addMenuItem(this._pinCurrent);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._joinMenu = new PopupMenu.PopupSubMenuMenuItem('Vocaux des amis', true);
        this._expanded = new Set(); // salons dépliés (pseudos visibles)
        this._speakers = new Map(); // id -> [widgets à anneau]
        this._joinMenu.icon.icon_name = 'system-users-symbolic';
        this.menu.addMenuItem(this._joinMenu);
        // GNOME n'ouvre pas un sous-menu vide : il garde toujours au moins une ligne,
        // et la liste est demandée dès l'ouverture de l'îlot (pas seulement du sous-menu)
        this._joinPlaceholder();
        this._joinMenu.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._loadChannels();
        });
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._send({cmd: 'channels'});
        });

        this._status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._status.add_style_class_name('zr-dc-status');
        this.menu.addMenuItem(this._status);

        this._bin = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'zdiscord']);
        this._cancel = new Gio.Cancellable();
        this._spawn();
        this._render();
    }

    // ------------------------------------------------------------ démon
    _spawn() {
        if (this._destroyed)
            return;
        try {
            this._proc = Gio.Subprocess.new(['python3', this._bin, 'daemon'],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._state = {ok: false, reason: 'missing', message: `zdiscord introuvable (${this._bin})`};
            this._render();
            return;
        }
        this._stdin = this._proc.get_stdin_pipe();
        this._reader = new Gio.DataInputStream({base_stream: this._proc.get_stdout_pipe()});
        this._readLine();
    }

    _readLine() {
        this._reader.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (_e) {
                return; // annulé
            }
            if (line === null) {
                // démon arrêté : on relance dans 5 s
                this._respawnId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                    this._respawnId = 0;
                    this._spawn();
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            try {
                this._onMessage(JSON.parse(line));
            } catch (e) {
                logError(e, 'zecross-rice: message zdiscord invalide');
            }
            this._readLine();
        });
    }

    _send(obj) {
        if (!this._stdin)
            return;
        const bytes = new TextEncoder().encode(`${JSON.stringify(obj)}\n`);
        this._stdin.write_bytes_async(new GLib.Bytes(bytes), GLib.PRIORITY_DEFAULT, null, (s, r) => {
            try {
                s.write_bytes_finish(r);
            } catch (_e) {}
        });
    }

    _onMessage(msg) {
        if (msg.type === 'state') {
            this._state = msg;
            this._render();
        } else if (msg.type === 'speaking') {
            this._setSpeaking(new Set(msg.ids ?? []));
        } else if (msg.type === 'channels') {
            this._fillChannels(msg);
        } else if (msg.type === 'error') {
            this._status.label.text = `Erreur : ${msg.message}`;
            this._status.visible = true;
        }
    }

    // ------------------------------------------------------------ rendu
    _avatar(m, size, cls) {
        const bin = new St.Bin({style_class: cls, width: size, height: size});
        if (m.avatar_file) {
            const uri = Gio.File.new_for_path(m.avatar_file).get_uri();
            bin.style = `background-image: url("${uri}"); background-size: cover;`;
        }
        if (m.speaking)
            bin.add_style_class_name('zr-speaking');
        if (m.id && cls !== 'zr-dc-face') {
            if (!this._speakers.has(m.id))
                this._speakers.set(m.id, []);
            this._speakers.get(m.id).push(bin);
        }
        return bin;
    }

    // seuls les anneaux changent quand quelqu'un parle : pas de reconstruction
    _setSpeaking(ids) {
        for (const [id, widgets] of this._speakers) {
            const on = ids.has(id);
            for (const w of widgets) {
                if (on)
                    w.add_style_class_name(w instanceof St.Label ? 'zr-speaking-text' : 'zr-speaking');
                else
                    w.remove_style_class_name(w instanceof St.Label ? 'zr-speaking-text' : 'zr-speaking');
            }
        }
    }

    _render() {
        const st = this._state;
        const inVoice = st.ok && st.in_voice;
        this._avatars.destroy_all_children();
        this._selfIcons.destroy_all_children();
        this._membersSection.removeAll();
        this._speakers.clear();
        this._status.visible = false;

        this._chanLabel.visible = inVoice;
        this._muteBtn.visible = this._deafBtn.visible = st.ok;
        this._leaveBtn.visible = inVoice;
        this._pinCurrent.visible = inVoice;
        if (inVoice)
            this._pinCurrentLabel.text = st.channel.pinned ? 'Désépingler ce vocal' : 'Épingler ce vocal';
        this._joinMenu.visible = st.ok;

        if (!st.ok) {
            this._me.visible = false;
            this._logo.visible = true;
            this._header.label.text = 'Discord';
            this._status.label.text = st.reason === 'setup'
                ? 'À configurer : « zdiscord setup » puis « zdiscord login »'
                : st.reason === 'missing' ? st.message : 'Discord n\'est pas lancé';
            this._status.visible = true;
            this.remove_style_class_name('zr-discord-live');
            return;
        }

        // ma photo de profil à la place du logo
        const me = st.me ?? {};
        if (me.avatar_file) {
            this._me.style = `background-image: url("${Gio.File.new_for_path(me.avatar_file).get_uri()}"); background-size: cover;`;
            this._me.visible = true;
            this._logo.visible = false;
        }
        const self = st.self ?? {};
        this._muteBtn._icon.icon_name = self.mute ? 'microphone-sensitivity-muted-symbolic' : 'microphone-sensitivity-high-symbolic';
        this._deafBtn._icon.icon_name = self.deaf ? 'audio-volume-muted-symbolic' : 'audio-headphones-symbolic';
        for (const [b, on] of [[this._muteBtn, self.mute], [this._deafBtn, self.deaf]]) {
            if (on)
                b.add_style_class_name('zr-dc-on');
            else
                b.remove_style_class_name('zr-dc-on');
        }
        if (self.mute)
            this._selfIcons.add_child(new St.Icon({icon_name: 'microphone-sensitivity-muted-symbolic', style_class: 'zr-discord-selficon'}));
        if (self.deaf)
            this._selfIcons.add_child(new St.Icon({icon_name: 'audio-volume-muted-symbolic', style_class: 'zr-discord-selficon'}));

        if (!inVoice) {
            this._header.label.text = 'Pas dans un vocal';
            this.remove_style_class_name('zr-discord-live');
            return;
        }
        this.add_style_class_name('zr-discord-live');
        const ch = st.channel;
        this._chanLabel.text = ch.name;
        this._header.label.text = ch.guild ? `${ch.name} · ${ch.guild}` : ch.name;

        const members = st.members ?? [];
        members.slice(0, 5).forEach(m => this._avatars.add_child(this._avatar(m, 20, 'zr-dc-avatar-sm')));

        for (const m of members) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'zr-dc-member'});
            item.add_child(this._avatar(m, 28, 'zr-dc-avatar'));
            const name = new St.Label({text: m.name, style_class: 'zr-dc-name', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            if (m.speaking)
                name.add_style_class_name('zr-speaking-text');
            this._speakers.get(m.id)?.push(name);
            item.add_child(name);
            if (m.muted)
                item.add_child(new St.Icon({icon_name: 'microphone-sensitivity-muted-symbolic', style_class: 'zr-dc-state'}));
            if (m.deafened)
                item.add_child(new St.Icon({icon_name: 'audio-volume-muted-symbolic', style_class: 'zr-dc-state'}));
            this._membersSection.addMenuItem(item);
        }
    }

    _joinPlaceholder() {
        const loading = new PopupMenu.PopupMenuItem('Recherche…', {reactive: false, can_focus: false});
        loading.add_style_class_name('zr-dc-status');
        this._joinMenu.menu.addMenuItem(loading);
    }

    _loadChannels() {
        // le démon renvoie aussitôt son dernier scan (pré-calculé), puis un scan frais
        if (this._joinMenu.menu.isEmpty())
            this._joinPlaceholder();
        this._send({cmd: 'channels'});
    }

    _fillChannels(msg) {
        this._lastChannels = msg;
        this._joinMenu.menu.removeAll();
        const current = this._state.channel?.id;
        const list = (msg.items ?? []).filter(c => c.id !== current);
        const note = text => {
            const it = new PopupMenu.PopupMenuItem(text, {reactive: false, can_focus: false});
            it.add_style_class_name('zr-dc-status');
            this._joinMenu.menu.addMenuItem(it);
        };
        if (list.length === 0)
            note(msg.friends_known === false ? 'Personne en vocal' : 'Aucun ami en vocal');
        for (const c of list)
            this._addChannel(c);
        if (msg.friends_known === false)
            note('Clique un vocal pour marquer tes amis ou l\'épingler');
    }

    _refill() {
        // après le clic (la ligne cliquée est détruite par la reconstruction)
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            if (!this._destroyed && this._lastChannels)
                this._fillChannels(this._lastChannels);
            return GLib.SOURCE_REMOVE;
        });
    }

    _addChannel(c) {
        const menu = this._joinMenu.menu;
        const friends = c.friends ?? [];
        const open = this._expanded.has(c.id);

        // ligne du vocal : pdp des amis + salon ; clic = déplier/replier
        const head = new DcToggleItem({style_class: 'zr-dc-chan'});
        const faces = new St.BoxLayout({style_class: 'zr-dc-faces', y_align: Clutter.ActorAlign.CENTER});
        friends.slice(0, 6).forEach(f => faces.add_child(this._avatar(f, 26, 'zr-dc-face')));
        head.add_child(faces);
        const txt = new St.BoxLayout({vertical: true, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'zr-dc-chan-txt'});
        const name = new St.Label({text: c.name, style_class: 'zr-dc-chan-name'});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        txt.add_child(name);
        const empty = (c.people ?? []).length === 0;
        const sub = new St.Label({text: empty ? `${c.guild} · vide` : c.guild, style_class: 'zr-dc-chan-guild'});
        sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        txt.add_child(sub);
        head.add_child(txt);
        if (c.pinned)
            head.add_child(new St.Icon({icon_name: 'view-pin-symbolic', style_class: 'zr-dc-pinned', y_align: Clutter.ActorAlign.CENTER}));
        head.add_child(new St.Icon({icon_name: open ? 'pan-down-symbolic' : 'pan-end-symbolic', style_class: 'zr-dc-chev', y_align: Clutter.ActorAlign.CENTER}));
        head._onToggle = () => {
            if (open)
                this._expanded.delete(c.id);
            else
                this._expanded.add(c.id);
            this._refill();
        };
        menu.addMenuItem(head);
        if (!open)
            return;

        // dépliée : chaque personne (pdp + pseudo + ☆), épingler, rejoindre
        const anyFriend = (c.people ?? []).some(p => p.friend);
        for (const f of c.people ?? friends) {
            const line = new DcToggleItem({style_class: 'zr-dc-friend', reactive: !f.me, can_focus: !f.me});
            line.add_child(this._avatar(f, 24, 'zr-dc-face'));
            const n = new St.Label({text: f.me ? `${f.name} (toi)` : f.name, style_class: 'zr-dc-name', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            n.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            if (!f.friend && anyFriend)
                n.add_style_class_name('zr-dc-stranger');
            line.add_child(n);
            if (!f.me) {
                const star = new St.Icon({icon_name: f.friend ? 'starred-symbolic' : 'non-starred-symbolic', style_class: `zr-dc-star${f.friend ? ' zr-dc-star-on' : ''}`, y_align: Clutter.ActorAlign.CENTER});
                line.add_child(star);
                line._onToggle = () => {
                    f.friend = !f.friend;
                    star.icon_name = f.friend ? 'starred-symbolic' : 'non-starred-symbolic';
                    if (f.friend)
                        star.add_style_class_name('zr-dc-star-on');
                    else
                        star.remove_style_class_name('zr-dc-star-on');
                    this._send({cmd: 'friend', id: f.id, name: f.name, on: f.friend});
                };
            }
            menu.addMenuItem(line);
        }
        const pin = new DcToggleItem({style_class: 'zr-dc-action'});
        pin.add_child(new St.Icon({icon_name: 'view-pin-symbolic', style_class: 'zr-dc-action-icon', y_align: Clutter.ActorAlign.CENTER}));
        pin.add_child(new St.Label({text: c.pinned ? 'Désépingler ce vocal' : 'Épingler ce vocal', style_class: 'zr-dc-action-label', y_align: Clutter.ActorAlign.CENTER}));
        pin._onToggle = () => this._send({cmd: 'pin', id: c.id, name: c.name, on: !c.pinned});
        menu.addMenuItem(pin);
        const join = new PopupMenu.PopupMenuItem('Rejoindre');
        join.add_style_class_name('zr-dc-join-item');
        join.connect('activate', () => this._send({cmd: 'join', id: c.id}));
        menu.addMenuItem(join);
    }

    destroy() {
        this._destroyed = true;
        this._cancel.cancel();
        if (this._respawnId)
            GLib.source_remove(this._respawnId);
        try {
            this._proc?.force_exit();
        } catch (_e) {}
        super.destroy();
    }
});

// --------------------------------------------------------- Îlot molette (zscroll)

// La simulation de molette est un projet à part (modules/zscroll, sous-module git facultatif) :
// l'îlot n'existe que si ~/.local/bin/zscroll est installé. Il pilote son mode « daemon »
// (une commande JSON par ligne sur stdin, une ligne d'état JSON par changement sur stdout).
// Les réglages (vitesse, mode, raccourcis) appartiennent à zscroll (config.toml) : la fenêtre
// « zscroll settings » et ce menu les modifient tous les deux, le démon republie l'état.
const ZSCROLL_BIN = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'zscroll']);
const SCROLL_MIN = 0.2, SCROLL_MAX = 40; // crans par seconde (bornes de zscroll)
const fmtSpeed = s => (s < 10 ? s.toFixed(1) : s.toFixed(0)).replace('.', ',');

// modificateurs d'un accélérateur GTK -> groupes de masques Clutter (chaque groupe doit être tenu)
function acceleratorMods(accel) {
    const M = Clutter.ModifierType;
    const groups = [];
    if (accel.includes('<Super>'))
        groups.push(M.SUPER_MASK | M.MOD4_MASK);
    if (accel.includes('<Control>'))
        groups.push(M.CONTROL_MASK);
    if (accel.includes('<Alt>'))
        groups.push(M.MOD1_MASK);
    if (accel.includes('<Shift>'))
        groups.push(M.SHIFT_MASK);
    return groups;
}

const ScrollIndicator = GObject.registerClass(
class ScrollIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Molette');
        this.add_style_class_name('zr-scroll-button');
        this._state = {ok: false, reason: 'starting', running: false, paused: false, speed: 3, dir: 'down', mode: 'hold'};
        this._paused = false; // dernière pause demandée au démon
        this._pausedAt = 0;
        this._grabs = {up: null, down: null}; // raccourcis pris auprès de Mutter
        this._held = null; // {dir, groups} : raccourci enfoncé

        // ---- barre : 🖱 ▲ ▼ vitesse
        const box = new St.BoxLayout({style_class: 'zr-scroll-box', y_align: Clutter.ActorAlign.CENTER});
        this._icon = new St.Icon({icon_name: 'input-mouse-symbolic', style_class: 'zr-scroll-icon'});
        const arrow = icon => new St.Bin({style_class: 'zr-scroll-arrow', reactive: true, track_hover: true,
            y_align: Clutter.ActorAlign.CENTER, child: new St.Icon({icon_name: icon, style_class: 'zr-scroll-arrow-icon'})});
        this._upBtn = arrow('go-up-symbolic');
        this._downBtn = arrow('go-down-symbolic');
        this._label = new St.Label({style_class: 'zr-scroll-label', y_align: Clutter.ActorAlign.CENTER});
        for (const w of [this._icon, this._upBtn, this._downBtn, this._label])
            box.add_child(w);
        this.add_child(box);

        // ---- menu : mode, vitesse, raccourcis, réglages
        this.menu.box.add_style_class_name('zr-scroll-menu');
        this._header = new PopupMenu.PopupMenuItem('Molette', {reactive: false, can_focus: false});
        this._header.add_style_class_name('zr-dc-header');
        this.menu.addMenuItem(this._header);

        const speedItem = new PopupMenu.PopupBaseMenuItem({activate: false, style_class: 'zr-scroll-speed'});
        speedItem.add_child(new St.Label({text: 'Vitesse', style_class: 'zr-scroll-speed-title', y_align: Clutter.ActorAlign.CENTER}));
        this._slider = new Slider.Slider(this._toSlider(3));
        this._slider.x_expand = true;
        this._slider.connect('notify::value', () => {
            if (!this._syncing)
                this._setSpeed(this._fromSlider(this._slider.value));
        });
        speedItem.add_child(this._slider);
        this._speedLabel = new St.Label({style_class: 'zr-scroll-speed-label', y_align: Clutter.ActorAlign.CENTER});
        speedItem.add_child(this._speedLabel);
        this.menu.addMenuItem(speedItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Raccourcis clavier'));
        this._modeItems = {};
        for (const [mode, text] of [['hold', 'Maintenir : défile tant que la touche est enfoncée'],
            ['toggle', 'Bascule : un appui démarre, un autre arrête']]) {
            const it = new DcToggleItem();
            it.add_child(new St.Label({text, style_class: 'zr-dc-action-label', y_align: Clutter.ActorAlign.CENTER}));
            it._onToggle = () => this._send({cmd: 'config', mode});
            this._modeItems[mode] = it;
            this.menu.addMenuItem(it);
        }
        // un raccourci par sens : clic, puis appui sur la touche ou le bouton de souris voulu
        this._keyItems = {};
        for (const dir of ['up', 'down']) {
            const it = new DcToggleItem({style_class: 'zr-scroll-key'});
            it._label = new St.Label({style_class: 'zr-scroll-key-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            it._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            it._hint = new St.Label({text: 'changer', style_class: 'zr-scroll-key-hint', y_align: Clutter.ActorAlign.CENTER});
            it.add_child(it._label);
            it.add_child(it._hint);
            it._onToggle = () => (this._capturing === dir ? this._stopCapture() : this._startCapture(dir));
            this._keyItems[dir] = it;
            this.menu.addMenuItem(it);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const settings = new PopupMenu.PopupMenuItem('Réglages de zscroll…');
        settings.connect('activate', () => {
            try {
                Gio.Subprocess.new([ZSCROLL_BIN, 'settings'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                logError(e, 'zecross-rice: zscroll settings');
            }
        });
        this.menu.addMenuItem(settings);

        this._status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._status.add_style_class_name('zr-dc-status');
        this._status.label.clutter_text.line_wrap = true;
        this.menu.addMenuItem(this._status);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                this._stopCapture();
            this._syncPause();
        });
        this._hookClicks();
        this._accelIds = [
            global.display.connect('accelerator-activated', (_d, action) => this._onAccel(action, true)),
        ];
        // relâchement signalé par Mutter (récent) ; sinon on surveille les modificateurs
        if (GObject.signal_lookup('accelerator-deactivated', Meta.Display.$gtype))
            this._accelIds.push(global.display.connect('accelerator-deactivated', (_d, action) => this._onAccel(action, false)));
        this._cancel = new Gio.Cancellable();
        this._spawn();
        this._render();
    }

    _toSlider(s) {
        return Math.log(Math.min(Math.max(s, SCROLL_MIN), SCROLL_MAX) / SCROLL_MIN) / Math.log(SCROLL_MAX / SCROLL_MIN);
    }

    _fromSlider(v) {
        return SCROLL_MIN * Math.pow(SCROLL_MAX / SCROLL_MIN, v);
    }

    // ▲ / ▼ : marche / arrêt dans ce sens ; ailleurs (icône, vitesse) ou clic droit : menu ;
    // molette sur l'îlot : vitesse. GNOME 46-49 (vfunc_event) comme 50+ (ClickGesture) ouvrent
    // le menu via menu.toggle() : on l'intercepte là, d'après le bouton et la position du clic.
    _hookClicks() {
        const toggleMenu = this.menu.toggle.bind(this.menu);
        const inside = (w, x, y) => {
            const r = w.get_transformed_extents();
            return x >= r.get_x() && x < r.get_x() + r.get_width() && y >= r.get_y() && y < r.get_y() + r.get_height();
        };
        this.menu.toggle = () => {
            const ev = Clutter.get_current_event();
            if (this._state.ok && !this.menu.isOpen && ev?.type() === Clutter.EventType.BUTTON_PRESS &&
                ev.get_button() === Clutter.BUTTON_PRIMARY) {
                const [x, y] = ev.get_coords();
                for (const [w, dir] of [[this._upBtn, 'up'], [this._downBtn, 'down']]) {
                    if (inside(w, x, y)) {
                        this._send({cmd: 'toggle', dir});
                        return;
                    }
                }
            }
            toggleMenu();
        };
        this.connect('scroll-event', (_a, event) => this._onScroll(event));
    }

    _onScroll(event) {
        // nos propres crans simulés (avant que la pause ait pris effet) ne doivent pas régler la vitesse
        if (this._state.running && (!this._paused || GLib.get_monotonic_time() - this._pausedAt < 250000))
            return Clutter.EVENT_STOP;
        let dy = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: dy = 1; break;
        case Clutter.ScrollDirection.DOWN: dy = -1; break;
        case Clutter.ScrollDirection.SMOOTH: dy = -event.get_scroll_delta()[1]; break;
        default: return Clutter.EVENT_STOP;
        }
        this._setSpeed(this._state.speed * Math.pow(1.15, dy));
        return Clutter.EVENT_STOP;
    }

    _setSpeed(s) {
        this._state.speed = Math.min(Math.max(s, SCROLL_MIN), SCROLL_MAX);
        this._send({cmd: 'set', speed: Math.round(this._state.speed * 10) / 10});
        this._render();
    }

    // ------------------------------------------------------------ raccourcis clavier
    // Sous Linux, une appli ne peut pas capter le clavier : le démon nous donne l'accélérateur,
    // on le prend auprès de Mutter et on lui renvoie appui / relâchement ({cmd: 'key'}).
    _syncHotkeys() {
        const st = this._state;
        for (const dir of ['up', 'down']) {
            // « native » : zscroll l'écoute lui-même (bouton de souris, ou Windows)
            const h = st.hotkeys?.[dir];
            const accel = (h && !h.native && h.gtk) || null;
            const cur = this._grabs[dir];
            if ((cur?.accel ?? null) === accel)
                continue;
            this._ungrab(dir);
            if (!accel)
                continue;
            const action = global.display.grab_accelerator(accel, Meta.KeyBindingFlags.NONE);
            if (action === Meta.KeyBindingAction.NONE) {
                this._grabs[dir] = {accel, action: 0}; // déjà pris : on ne réessaie pas en boucle
                continue;
            }
            const name = Meta.external_binding_name_for_action(action);
            Main.wm.allowKeybinding(name, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._grabs[dir] = {accel, action, name, groups: acceleratorMods(accel)};
        }
    }

    _ungrab(dir) {
        const g = this._grabs[dir];
        if (g?.action) {
            global.display.ungrab_accelerator(g.action);
            Main.wm.allowKeybinding(g.name, Shell.ActionMode.NONE);
        }
        this._grabs[dir] = null;
    }

    _onAccel(action, pressed) {
        const dir = ['up', 'down'].find(d => this._grabs[d]?.action === action);
        if (!dir)
            return;
        if (pressed) {
            if (this._held)
                return; // répétition automatique de la touche
            this._held = {dir, groups: this._grabs[dir].groups};
            this._send({cmd: 'key', dir, on: true});
            this._watchRelease();
        } else if (this._held?.dir === dir) {
            this._release();
        }
    }

    // ------------------------------------------------------------ capture d'un raccourci
    // Menu ouvert, GNOME ne distribue les événements qu'à l'acteur du menu (le « grab ») :
    // c'est donc lui qu'on écoute, en phase de capture. Les boutons de souris que zscroll écoute
    // déjà ne nous parviennent pas : le démon, en mode capture, nous les signale ({type: 'button'}).
    _startCapture(dir) {
        this._stopCapture();
        this._capturing = dir;
        this._lastError = null;
        this._captureActor = this.menu.actor;
        this._captureId = this._captureActor.connect('captured-event', (_a, ev) => this._onCaptureEvent(ev));
        this._send({cmd: 'capture', on: true});
        this._render();
    }

    _stopCapture() {
        if (this._captureId)
            this._captureActor.disconnect(this._captureId);
        this._captureId = 0;
        if (this._capturing) {
            this._capturing = null;
            this._send({cmd: 'capture', on: false});
            this._render();
        }
    }

    _onCaptureEvent(ev) {
        const type = ev.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            // Mutter : BTN_SIDE = 8, BTN_EXTRA = 9, BTN_FORWARD = 10, BTN_BACK = 11
            const btn = {8: 'Mouse4', 11: 'Mouse4', 9: 'Mouse5', 10: 'Mouse5'}[ev.get_button()];
            if (!btn)
                return Clutter.EVENT_PROPAGATE; // clic normal : le menu reste utilisable
            this._applyCapture(btn);
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.BUTTON_RELEASE)
            return [8, 9, 10, 11].includes(ev.get_button()) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        if (type === Clutter.EventType.KEY_RELEASE)
            return Clutter.EVENT_STOP;
        if (type !== Clutter.EventType.KEY_PRESS)
            return Clutter.EVENT_PROPAGATE;

        const sym = ev.get_key_symbol();
        if (sym === Clutter.KEY_Escape) {
            this._stopCapture();
            return Clutter.EVENT_STOP;
        }
        const K = Clutter;
        const modifierKeys = [K.KEY_Control_L, K.KEY_Control_R, K.KEY_Shift_L, K.KEY_Shift_R, K.KEY_Alt_L, K.KEY_Alt_R,
            K.KEY_Super_L, K.KEY_Super_R, K.KEY_Meta_L, K.KEY_Meta_R, K.KEY_ISO_Level3_Shift, K.KEY_Caps_Lock, K.KEY_Hyper_L];
        if (modifierKeys.includes(sym))
            return Clutter.EVENT_STOP; // on attend la touche principale
        const named = {[K.KEY_Up]: 'Up', [K.KEY_Down]: 'Down', [K.KEY_Left]: 'Left', [K.KEY_Right]: 'Right',
            [K.KEY_Page_Up]: 'PageUp', [K.KEY_Page_Down]: 'PageDown', [K.KEY_Home]: 'Home', [K.KEY_End]: 'End',
            [K.KEY_space]: 'Space'};
        let key = named[sym];
        if (!key && sym >= K.KEY_F1 && sym <= K.KEY_F1 + 23)
            key = `F${sym - K.KEY_F1 + 1}`;
        if (!key) {
            const ch = String.fromCodePoint(Clutter.keysym_to_unicode(sym) || 0x20);
            if (/^[a-z0-9]$/i.test(ch))
                key = ch.toUpperCase();
        }
        if (!key) {
            this._lastError = 'Touche non prise en charge : flèches, PageUp/Down, Début/Fin, Espace, A-Z, 0-9, F1-F24.';
            this._render();
            return Clutter.EVENT_STOP;
        }
        const st = ev.get_state(), M = Clutter.ModifierType;
        const mods = [[M.SUPER_MASK | M.MOD4_MASK, 'Super'], [M.CONTROL_MASK, 'Ctrl'], [M.MOD1_MASK, 'Alt'], [M.SHIFT_MASK, 'Shift']]
            .filter(([m]) => st & m).map(([, n]) => n);
        if (!mods.length) {
            this._lastError = 'Ajoute Ctrl, Alt, Shift ou Super à la touche (ou utilise un bouton latéral de la souris).';
            this._render();
            return Clutter.EVENT_STOP;
        }
        this._applyCapture([...mods, key].join('+'));
        return Clutter.EVENT_STOP;
    }

    _applyCapture(text) {
        const dir = this._capturing;
        this._stopCapture();
        this._lastError = null;
        this._send({cmd: 'config', [dir === 'up' ? 'hotkey_up' : 'hotkey_down']: text});
    }

    _release() {
        if (!this._held)
            return;
        this._send({cmd: 'key', dir: this._held.dir, on: false});
        this._held = null;
    }

    // filet de sécurité : relâcher un modificateur du raccourci vaut relâchement
    _watchRelease() {
        if (this._releaseTimer)
            return;
        this._releaseTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            if (this._held) {
                const mods = global.get_pointer()[2];
                if (this._held.groups.every(g => mods & g))
                    return GLib.SOURCE_CONTINUE;
                this._release();
            }
            this._releaseTimer = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    // ------------------------------------------------------------ pause
    // Le défilement va sous le pointeur : on le suspend quand le pointeur est sur la barre,
    // quand un menu de la barre est ouvert ou pendant la vue d'ensemble.
    _shouldPause() {
        if (this.menu.isOpen || Main.panel.menuManager.activeMenu || Main.overview.visible)
            return true;
        const [x, y] = global.get_pointer();
        const r = Main.layoutManager.panelBox.get_transformed_extents();
        return x >= r.get_x() && x < r.get_x() + r.get_width() && y >= r.get_y() && y < r.get_y() + r.get_height();
    }

    _syncPause() {
        const want = this._state.running && this._shouldPause();
        if (want !== this._paused) {
            this._paused = want;
            if (want)
                this._pausedAt = GLib.get_monotonic_time();
            this._send({cmd: 'pause', on: want});
        }
        if (this._state.running && !this._pauseTimer) {
            this._pauseTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                this._syncPause();
                if (this._state.running)
                    return GLib.SOURCE_CONTINUE;
                this._pauseTimer = 0;
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    // ------------------------------------------------------------ démon
    _spawn() {
        if (this._destroyed)
            return;
        try {
            this._proc = Gio.Subprocess.new([ZSCROLL_BIN, 'daemon'],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (_e) {
            this._state = {...this._state, ok: false, running: false, reason: 'missing', message: `zscroll introuvable (${ZSCROLL_BIN})`};
            this._render();
            return;
        }
        this._paused = false;
        this._outQueue = [];
        this._writing = false;
        this._stdin = this._proc.get_stdin_pipe();
        this._reader = new Gio.DataInputStream({base_stream: this._proc.get_stdout_pipe()});
        this._readLine();
    }

    _readLine() {
        this._reader.read_line_async(GLib.PRIORITY_DEFAULT, this._cancel, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (_e) {
                return; // annulé
            }
            if (line === null) {
                this._stdin = null;
                this._held = null;
                this._state = {...this._state, ok: false, running: false, reason: 'offline', message: 'zscroll s\'est arrêté, relance…'};
                this._render();
                this._respawnId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
                    this._respawnId = 0;
                    this._spawn();
                    return GLib.SOURCE_REMOVE;
                });
                return;
            }
            try {
                const msg = JSON.parse(line);
                if (msg.type === 'state') {
                    this._state = msg;
                    this._lastError = null;
                    this._syncHotkeys();
                    this._render();
                    this._syncPause();
                } else if (msg.type === 'button') {
                    if (this._capturing)
                        this._applyCapture(msg.text);
                } else if (msg.type === 'error') {
                    this._lastError = msg.message;
                    this._render();
                }
            } catch (e) {
                logError(e, 'zecross-rice: message zscroll invalide');
            }
            this._readLine();
        });
    }

    // Une seule écriture à la fois sur le tube : deux write_bytes_async simultanés échouent
    // (« opération déjà en cours ») et la commande serait perdue.
    _send(obj) {
        if (!this._stdin)
            return;
        (this._outQueue ??= []).push(`${JSON.stringify(obj)}\n`);
        if (!this._writing)
            this._flush();
    }

    _flush() {
        const line = this._outQueue.shift();
        if (line === undefined || !this._stdin) {
            this._writing = false;
            return;
        }
        this._writing = true;
        const bytes = new GLib.Bytes(new TextEncoder().encode(line));
        this._stdin.write_bytes_async(bytes, GLib.PRIORITY_DEFAULT, null, (s, r) => {
            try {
                s.write_bytes_finish(r);
            } catch (_e) {}
            this._flush();
        });
    }

    // ------------------------------------------------------------ affichage
    _render() {
        const st = this._state;
        const run = st.ok && st.running;
        const cls = (w, name, on) => on ? w.add_style_class_name(name) : w.remove_style_class_name(name);
        cls(this, 'zr-scroll-on', run);
        cls(this, 'zr-scroll-paused', run && st.paused);
        cls(this, 'zr-scroll-off', !st.ok);
        cls(this._upBtn, 'zr-scroll-active', run && st.dir === 'up');
        cls(this._downBtn, 'zr-scroll-active', run && st.dir === 'down');
        this._label.text = fmtSpeed(st.speed);

        this._syncing = true;
        this._slider.value = this._toSlider(st.speed);
        this._syncing = false;
        this._speedLabel.text = `${fmtSpeed(st.speed)} crans/s`;
        for (const [mode, it] of Object.entries(this._modeItems))
            it.setOrnament(st.mode === mode ? PopupMenu.Ornament.DOT : (PopupMenu.Ornament.NO_DOT ?? PopupMenu.Ornament.NONE));

        for (const d of ['up', 'down']) {
            const it = this._keyItems[d], h = st.hotkeys?.[d];
            const arrow = d === 'up' ? '▲' : '▼';
            const capturing = this._capturing === d;
            if (capturing)
                it._label.text = `${arrow}  Appuie sur la touche ou le bouton de souris…`;
            else if (!h)
                it._label.text = `${arrow}  —`;
            else if (h.error)
                it._label.text = `${arrow}  ${h.text} (invalide)`;
            else {
                const taken = !h.native && this._grabs[d] && !this._grabs[d].action;
                it._label.text = `${arrow}  ${h.label}${taken ? ' — déjà pris par GNOME' : ''}`;
            }
            it._hint.text = capturing ? 'Échap' : 'changer';
            cls(it, 'zr-scroll-capturing', capturing);
        }

        const lines = [];
        if (!st.ok)
            lines.push(st.message ?? 'zscroll démarre…');
        if (st.config_error)
            lines.push(`config.toml illisible : ${st.config_error}`);
        if (this._lastError)
            lines.push(this._lastError);
        if (!lines.length)
            lines.push('▲ ▼ : marche / arrêt · molette sur l\'îlot : vitesse.\nLe défilement va à la fenêtre sous le pointeur.\nRaccourci : touche avec Ctrl / Alt / Shift / Super, ou bouton latéral de souris.');
        this._status.label.text = lines.join('\n');
    }

    destroy() {
        this._destroyed = true;
        this._cancel.cancel();
        this._accelIds.forEach(id => global.display.disconnect(id));
        this._stopCapture();
        this._ungrab('up');
        this._ungrab('down');
        for (const id of [this._respawnId, this._pauseTimer, this._releaseTimer]) {
            if (id)
                GLib.source_remove(id);
        }
        try {
            this._proc?.force_exit();
        } catch (_e) {}
        super.destroy();
    }
});

// ---------------------------------------------------------------- Extension

// Fenêtre active (hors Kando / bureau) écrite dans $XDG_RUNTIME_DIR/zecross-rice-focus.json
// pour zgithub : sous Wayland, xprop ne voit pas les fenêtres natives.
const FOCUS_IGNORED = new Set(['kando', 'gjs', 'gnome-shell', 'desktop icons', 'ding']);

class FocusTracker {
    constructor() {
        this._file = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zecross-rice-focus.json']);
        this._win = null;
        this._titleId = 0;
        this._focusId = global.display.connect('notify::focus-window', () => this._onFocus());
        this._onFocus();
    }

    _onFocus() {
        const win = global.display.focus_window;
        if (!win || win.get_window_type() !== Meta.WindowType.NORMAL || win.skip_taskbar)
            return;
        const ids = [win.get_wm_class(), win.get_wm_class_instance(), win.get_gtk_application_id()]
            .map(v => (v ?? '').toLowerCase());
        // la roue Kando (« menu.kando.Kando » sous Wayland) ne doit pas remplacer la vraie fenêtre
        if (ids.some(v => FOCUS_IGNORED.has(v) || v.includes('kando')))
            return;
        if (this._win !== win) {
            if (this._win && this._titleId)
                this._win.disconnect(this._titleId);
            this._win = win;
            this._titleId = win.connect('notify::title', () => this._write());
            win.connect('unmanaged', () => {
                if (this._win === win) {
                    this._win = null;
                    this._titleId = 0;
                }
            });
        }
        this._write();
    }

    _write() {
        const win = this._win;
        if (!win)
            return;
        const data = {
            wm_class: win.get_wm_class() ?? '',
            wm_class_instance: win.get_wm_class_instance() ?? '',
            app_id: win.get_gtk_application_id() ?? '',
            title: win.get_title() ?? '',
            pid: win.get_pid(),
            time: Date.now(),
        };
        try {
            GLib.file_set_contents(this._file, JSON.stringify(data));
        } catch (e) {
            console.warn(`zecross-rice: focus ${e}`);
        }
    }

    destroy() {
        global.display.disconnect(this._focusId);
        if (this._win && this._titleId)
            this._win.disconnect(this._titleId);
        this._win = null;
    }
}

// Demande de mise au premier plan ($XDG_RUNTIME_DIR/zecross-rice-raise.json, écrit par zgithub) :
// sous Wayland, un navigateur déjà ouvert ne peut pas se mettre devant tout seul.
class WindowRaiser {
    constructor() {
        this._path = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zecross-rice-raise.json']);
        this._mon = Gio.File.new_for_path(this._path).monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monId = this._mon.connect('changed', () => this._onRequest());
        this._timer = 0;
        this._last = 0;
    }

    _onRequest() {
        let req;
        try {
            const [, bytes] = GLib.file_get_contents(this._path);
            req = JSON.parse(new TextDecoder().decode(bytes));
        } catch (e) {
            return;
        }
        const match = String(req.match ?? '').toLowerCase();
        if (!match || req.t === this._last || Date.now() - req.t > 5000)
            return;
        this._last = req.t;
        if (this._timer)
            GLib.source_remove(this._timer);
        let tries = 0;
        let done = 0;
        // on réessaie ~4 s (navigateur qui démarre), et on réactive une fois après l'ouverture de l'onglet
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            tries++;
            const win = this._find(match);
            if (win) {
                Main.activateWindow(win);
                done++;
            }
            if (done >= 2 || tries >= 16) {
                this._timer = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _find(match) {
        const wins = global.display.list_all_windows().filter(w => {
            if (w.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            return [w.get_wm_class(), w.get_wm_class_instance(), w.get_gtk_application_id()]
                .some(v => (v ?? '').toLowerCase().includes(match));
        });
        wins.sort((a, b) => b.get_user_time() - a.get_user_time());
        return wins[0] ?? null;
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._mon.disconnect(this._monId);
        this._mon.cancel();
    }
}

// ------------------------------------------- Page GitHub du menu de la date
// Le bouton du milieu (date) garde son agenda ; deux onglets en haut du menu
// basculent vers une page avec la grille de contributions GitHub de l'année
// (via « gh api graphql ») et les derniers commits des dépôts git du dossier perso.

const GH_QUERY = 'query{viewer{login avatarUrl(size: 160) followers{totalCount} following{totalCount} ' +
    'repositories(ownerAffiliations: OWNER){totalCount} pullRequests{totalCount} contributionsCollection{contributionCalendar{' +
    'totalContributions weeks{contributionDays{date weekday contributionCount contributionLevel}}}}}}';
const GH_LEVELS = {NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4};
const GH_STALE_MS = 10 * 60_000;
const GH_CELL_STEP = 11; // case de 9 px + 2 px d'écart (doit suivre le CSS .zr-gh-cell)
const GIT_HISTORY_MAX = 10;
// dépôts sous le dossier perso (mêmes exclusions que zgithub), puis les commits
// des 60 derniers jours signés avec l'adresse git configurée dans chaque dépôt
const GIT_HISTORY_SCRIPT = `
find "$HOME" -maxdepth 5 \\( -name node_modules -o -name .cache -o -name .local -o -name .npm \\
  -o -name .cargo -o -name .rustup -o -name snap -o -name .gradle -o -name .m2 -o -name .nvm \\
  -o -name .config -o -name .mozilla -o -name .claude -o -name target -o -name build -o -name dist \\
  -o -name .venv -o -name venv \\) -prune -o -name .git -print -prune 2>/dev/null |
while IFS= read -r g; do
  r=\${g%/.git}
  e=$(git -C "$r" config user.email) || continue
  git -C "$r" log --all --since=60.days --author="$e" -n 15 --format='%ct%x1f%h%x1f%s' 2>/dev/null |
    while IFS= read -r l; do printf '%s\\037%s\\n' "$r" "$l"; done
done`;

async function runCapture(argv, cancellable) {
    const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [out, err] = await proc.communicate_utf8_async(null, cancellable);
    if (!proc.get_successful())
        throw new Error((err ?? '').trim().split('\n').pop() || `code ${proc.get_exit_status()}`);
    return out ?? '';
}

function formatAgo(unix) {
    const secs = Math.max(0, Math.floor(Date.now() / 1000) - unix);
    if (secs < 60)
        return 'à l\'instant';
    if (secs < 3600)
        return `il y a ${Math.floor(secs / 60)} min`;
    if (secs < 86400)
        return `il y a ${Math.floor(secs / 3600)} h`;
    const days = Math.floor(secs / 86400);
    if (days === 1)
        return 'hier';
    if (days < 7)
        return `il y a ${days} j`;
    return GLib.DateTime.new_from_unix_local(unix).format('%e %b').trim();
}

function plural(n, word) {
    return `${n} ${word}${n > 1 ? 's' : ''}`;
}

// séparateur décoratif : ligne qui s'allume vers le centre, losange, titre, losange, ligne
function neonDivider(text) {
    const row = new St.BoxLayout({style_class: 'zr-divider', x_expand: true});
    const line = side => new St.Widget({style_class: `zr-divider-line zr-divider-${side}`, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    const diamond = () => new St.Widget({
        style_class: 'zr-divider-diamond', y_align: Clutter.ActorAlign.CENTER,
        pivot_point: new Graphene.Point({x: 0.5, y: 0.5}), rotation_angle_z: 45,
    });
    row.add_child(line('left'));
    row.add_child(diamond());
    row.add_child(new St.Label({text, style_class: 'zr-divider-text', y_align: Clutter.ActorAlign.CENTER}));
    row.add_child(diamond());
    row.add_child(line('right'));
    return row;
}

class DateMenuGithubPage {
    constructor() {
        this._dateMenu = Main.panel.statusArea.dateMenu;
        const menu = this._dateMenu.menu;
        this._menu = menu;
        // l'agenda d'origine : premier enfant de la boîte du menu (calendrier + notifications)
        this._agenda = menu.box.get_first_child();
        this._cancellable = new Gio.Cancellable();
        this._lastOk = 0;
        this._loading = false;

        // ---- onglets
        this._tabs = new St.BoxLayout({style_class: 'zr-dm-tabs', x_align: Clutter.ActorAlign.CENTER});
        this._agendaTab = this._makeTab('Agenda', () => this._show(false));
        this._githubTab = this._makeTab('GitHub', () => this._show(true));
        menu.box.insert_child_at_index(this._tabs, 0);

        // ---- page
        this._page = new St.BoxLayout({vertical: true, style_class: 'zr-gh-page', visible: false});

        // carte de profil : photo, pseudo, compteurs, puis quatre chiffres clés
        const profile = new St.BoxLayout({vertical: true, style_class: 'zr-gh-profile', x_align: Clutter.ActorAlign.CENTER});
        // photo de profil : téléchargée une fois puis gardée dans ~/.cache/zecross-rice ; clic = profil
        this._avatar = new St.Button({style_class: 'zr-gh-avatar', can_focus: true});
        this._avatar.connect('clicked', () => this._openUrl(`https://github.com/${this._user ?? ''}`));
        // anneau fin décollé de la photo (déco néon)
        this._avatarRing = new St.Bin({style_class: 'zr-gh-avatar-ring', visible: false, x_align: Clutter.ActorAlign.CENTER, child: this._avatar});
        profile.add_child(this._avatarRing);
        this._login = new St.Button({label: 'GitHub', style_class: 'zr-gh-login', can_focus: true, x_align: Clutter.ActorAlign.CENTER});
        this._login.connect('clicked', () => this._openUrl(`https://github.com/${this._user ?? ''}`));
        profile.add_child(this._login);
        this._meta = new St.Label({text: '', style_class: 'zr-gh-meta', x_align: Clutter.ActorAlign.CENTER});
        profile.add_child(this._meta);
        this._page.add_child(profile);

        const stats = new St.BoxLayout({style_class: 'zr-gh-stats', x_expand: true});
        this._stats = {};
        for (const [key, label] of [['total', 'contributions · 1 an'], ['streak', 'série en cours'],
            ['best', 'meilleure série'], ['prs', 'pull requests']]) {
            const tile = new St.BoxLayout({vertical: true, style_class: 'zr-gh-stat', x_expand: true});
            const value = new St.Label({text: '—', style_class: 'zr-gh-stat-value', x_align: Clutter.ActorAlign.CENTER});
            tile.add_child(value);
            tile.add_child(new St.Label({text: label, style_class: 'zr-gh-stat-label', x_align: Clutter.ActorAlign.CENTER}));
            stats.add_child(tile);
            this._stats[key] = value;
        }
        this._page.add_child(stats);

        this._page.add_child(neonDivider('Contributions'));
        const gridFrame = new St.BoxLayout({vertical: true, style_class: 'zr-gh-frame'});
        this._page.add_child(gridFrame);
        this._info = new St.Label({text: 'Chargement…', style_class: 'zr-gh-info'});
        gridFrame.add_child(this._info);

        this._months = new St.Widget({style_class: 'zr-gh-months'}); // FixedLayout : un nom de mois par colonne
        const calendar = new St.BoxLayout({vertical: true, style_class: 'zr-gh-calendar'});
        calendar.add_child(this._months);
        const gridRow = new St.BoxLayout({style_class: 'zr-gh-grid-row'});
        const weekdays = new St.BoxLayout({vertical: true, style_class: 'zr-gh-weekdays'});
        ['', 'lun', '', 'mer', '', 'ven', ''].forEach(d =>
            weekdays.add_child(new St.Label({text: d, style_class: 'zr-gh-weekday'})));
        gridRow.add_child(weekdays);
        this._grid = new St.BoxLayout({style_class: 'zr-gh-grid'});
        gridRow.add_child(this._grid);
        calendar.add_child(gridRow);
        gridFrame.add_child(calendar);

        const legend = new St.BoxLayout({style_class: 'zr-gh-legend', x_align: Clutter.ActorAlign.END});
        legend.add_child(new St.Label({text: 'Moins', style_class: 'zr-gh-legend-text'}));
        for (let l = 0; l <= 4; l++)
            legend.add_child(new St.Widget({style_class: `zr-gh-cell zr-gh-l${l}`, y_align: Clutter.ActorAlign.CENTER}));
        legend.add_child(new St.Label({text: 'Plus', style_class: 'zr-gh-legend-text'}));
        gridFrame.add_child(legend);

        this._page.add_child(neonDivider('Historique git récent'));
        this._history = new St.BoxLayout({vertical: true, style_class: 'zr-gh-history zr-gh-frame'});
        this._page.add_child(this._history);

        // pied : état de la mise à jour + petit bouton d'actualisation
        const foot = new St.BoxLayout({style_class: 'zr-gh-foot'});
        this._status = new St.Label({text: '', style_class: 'zr-gh-status', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        foot.add_child(this._status);
        const refresh = new St.Button({
            style_class: 'zr-gh-icon-btn', can_focus: true, y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 12}),
        });
        refresh.connect('clicked', () => this.refresh());
        foot.add_child(refresh);
        this._page.add_child(foot);

        menu.box.add_child(this._page);

        // à chaque fermeture, le menu revient sur l'agenda
        this._openId = menu.connect('open-state-changed', (_m, open) => {
            if (!open)
                this._show(false);
        });
        this._show(false);
    }

    _makeTab(text, onClick) {
        const tab = new St.Button({label: text, style_class: 'zr-dm-tab', can_focus: true, toggle_mode: false});
        tab.connect('clicked', onClick);
        this._tabs.add_child(tab);
        return tab;
    }

    _show(github) {
        // pas de min_width/min_height forcés ici : un minimum plus grand que la taille
        // naturelle du contenu fait planter GNOME Shell 50 (signal 6)
        this._page.visible = github;
        if (this._agenda)
            this._agenda.visible = !github;
        this._agendaTab.checked = !github;
        this._githubTab.checked = github;
        if (github && Date.now() - this._lastOk > GH_STALE_MS)
            this.refresh();
    }

    _openUrl(url) {
        this._menu.close();
        try {
            Gio.AppInfo.launch_default_for_uri(url, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error('zecross-rice: ouverture impossible', e);
        }
    }

    async refresh() {
        if (this._loading)
            return;
        this._loading = true;
        this._status.text = 'Actualisation…';
        const [gh, git] = await Promise.allSettled([
            runCapture(['gh', 'api', 'graphql', '-f', `query=${GH_QUERY}`], this._cancellable),
            runCapture(['bash', '-c', GIT_HISTORY_SCRIPT], this._cancellable),
        ]);
        this._loading = false;
        if (this._cancellable.is_cancelled())
            return;

        const errors = [];
        try {
            if (gh.status === 'rejected')
                throw gh.reason;
            this._applyCalendar(JSON.parse(gh.value).data.viewer);
        } catch (e) {
            errors.push(`GitHub : ${e.message}`);
            if (!this._user)
                this._info.text = 'Grille indisponible — « gh auth login » ?';
        }
        try {
            if (git.status === 'rejected')
                throw git.reason;
            this._applyHistory(git.value);
        } catch (e) {
            errors.push(`git : ${e.message}`);
        }
        if (errors.length === 0)
            this._lastOk = Date.now();
        this._status.text = errors.length
            ? errors.join(' · ')
            : `Mis à jour à ${GLib.DateTime.new_now_local().format('%H:%M')}`;
    }

    _applyCalendar(viewer) {
        const cal = viewer.contributionsCollection.contributionCalendar;
        this._user = viewer.login;
        this._login.label = `@${viewer.login}`;
        if (viewer.avatarUrl)
            this._loadAvatar(viewer.avatarUrl).catch(e => console.error('zecross-rice: photo GitHub', e));
        this._total = 'Survole une case pour le détail du jour';
        this._info.text = this._total;
        this._meta.text = [plural(viewer.repositories?.totalCount ?? 0, 'dépôt'),
            plural(viewer.followers?.totalCount ?? 0, 'abonné'),
            plural(viewer.following?.totalCount ?? 0, 'abonnement')].join('  ·  ');

        // séries : jours d'affilée avec au moins une contribution (aujourd'hui vide ne casse pas la série)
        const days = cal.weeks.flatMap(w => w.contributionDays);
        let best = 0, run = 0;
        for (const d of days) {
            run = d.contributionCount > 0 ? run + 1 : 0;
            best = Math.max(best, run);
        }
        let streak = 0;
        for (let i = days.length - 1; i >= 0; i--) {
            if (days[i].contributionCount > 0)
                streak++;
            else if (i !== days.length - 1)
                break;
        }
        this._stats.total.text = `${cal.totalContributions}`;
        this._stats.streak.text = `${streak} j`;
        this._stats.best.text = `${best} j`;
        this._stats.prs.text = `${viewer.pullRequests?.totalCount ?? 0}`;

        this._grid.destroy_all_children();
        this._months.destroy_all_children();
        const step = GH_CELL_STEP * scale();
        let lastMonth = -1;
        cal.weeks.forEach((week, i) => {
            const col = new St.BoxLayout({vertical: true, style_class: 'zr-gh-week'});
            // la première semaine peut commencer en milieu de semaine (0 = dimanche)
            for (let pad = 0; pad < (week.contributionDays[0]?.weekday ?? 0); pad++)
                col.add_child(new St.Widget({style_class: 'zr-gh-cell zr-gh-empty'}));
            for (const day of week.contributionDays) {
                const level = GH_LEVELS[day.contributionLevel] ?? 0;
                const cell = new St.Widget({style_class: `zr-gh-cell zr-gh-l${level}`, reactive: true, track_hover: true});
                const [y, m, d] = day.date.split('-').map(Number);
                cell.connect('notify::hover', () => {
                    this._info.text = cell.hover
                        ? `${plural(day.contributionCount, 'contribution')} · ` +
                          GLib.DateTime.new_local(y, m, d, 0, 0, 0).format('%A %e %B %Y').replace(/\s+/g, ' ')
                        : this._total;
                });
                col.add_child(cell);
            }
            this._grid.add_child(col);

            // nom du mois au-dessus de la première semaine qui le contient
            const first = week.contributionDays[0]?.date;
            if (!first)
                return;
            const [y, m] = first.split('-').map(Number);
            if (m !== lastMonth) {
                if (lastMonth !== -1 && i < cal.weeks.length - 2) {
                    const label = new St.Label({
                        text: GLib.DateTime.new_local(y, m, 1, 0, 0, 0).format('%b').replace('.', ''),
                        style_class: 'zr-gh-month',
                    });
                    label.set_position(Math.round(i * step), 0);
                    this._months.add_child(label);
                }
                lastMonth = m;
            }
        });
    }

    async _loadAvatar(url) {
        // un nom par adresse : le cache d'images de GNOME ne relit pas un fichier modifié
        const dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'zecross-rice']);
        const path = GLib.build_filenamev([dir, `github-avatar-${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1)}.png`]);
        const file = Gio.File.new_for_path(path);
        if (!file.query_exists(null)) {
            this._http ??= new Soup.Session({timeout: 15, user_agent: 'zecross-rice-gnome'});
            const msg = Soup.Message.new('GET', url);
            const bytes = await this._http.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable);
            if (msg.get_status() !== 200)
                throw new Error(`HTTP ${msg.get_status()}`);
            GLib.mkdir_with_parents(dir, 0o700);
            file.replace_contents(bytes.get_data(), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        }
        this._avatar.style = `background-image: url("${file.get_uri()}");`;
        this._avatarRing.show();
    }

    _applyHistory(out) {
        const seen = new Set();
        const commits = [];
        for (const line of out.split('\n')) {
            const [repo, ts, hash, ...subject] = line.split('\x1f');
            if (!hash || seen.has(hash))
                continue;
            seen.add(hash);
            commits.push({repo: GLib.path_get_basename(repo), ts: Number(ts), hash, subject: subject.join(' ')});
        }
        commits.sort((a, b) => b.ts - a.ts);

        this._history.destroy_all_children();
        if (commits.length === 0) {
            this._history.add_child(new St.Label({text: 'Aucun commit ces 60 derniers jours', style_class: 'zr-gh-empty-text'}));
            return;
        }
        for (const c of commits.slice(0, GIT_HISTORY_MAX)) {
            const row = new St.BoxLayout({style_class: 'zr-gh-commit', reactive: true, track_hover: true});
            const repo = new St.Label({text: c.repo, style_class: 'zr-gh-repo', y_align: Clutter.ActorAlign.CENTER});
            repo.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(repo);
            const subject = new St.Label({text: c.subject, style_class: 'zr-gh-subject', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            subject.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(subject);
            row.add_child(new St.Label({text: formatAgo(c.ts), style_class: 'zr-gh-ago', y_align: Clutter.ActorAlign.CENTER}));
            this._history.add_child(row);
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._http?.abort();
        if (this._openId)
            this._menu.disconnect(this._openId);
        this._openId = 0;
        if (this._agenda)
            this._agenda.visible = true;
        this._tabs.destroy();
        this._page.destroy();
    }
}

export default class ZecrossRiceCore {
    constructor(ext) {
        this._ext = ext;
    }

    enable() {
        this._bin = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'zsearch']);
        this._settings = this._ext.getSettings();

        this._indicator = new ClaudeIndicator();
        Main.panel.addToStatusArea('zr-claude', this._indicator, 0, 'right');
        this._spotify = new SpotifyIndicator();
        Main.panel.addToStatusArea('zr-spotify', this._spotify, 1, 'left');
        this._discord = new DiscordIndicator();
        Main.panel.addToStatusArea('zr-discord', this._discord, 2, 'left');
        // îlot molette : seulement si le module facultatif zscroll est installé
        if (GLib.file_test(ZSCROLL_BIN, GLib.FileTest.IS_EXECUTABLE)) {
            this._scroll = new ScrollIndicator();
            Main.panel.addToStatusArea('zr-scroll', this._scroll, 3, 'left');
        }
        this._islands = new PanelIslands();
        if (Main.panel.statusArea.dateMenu)
            this._githubPage = new DateMenuGithubPage();

        this._dockSearch = new DockSearch(() => this.openLauncher());
        this._rounder = new WindowRounder();
        this._placer = new LaunchPlacer();
        this._bottomGap = new BottomGap();
        this._focus = new FocusTracker();
        this._raiser = new WindowRaiser();

        Main.wm.addKeybinding('open-launcher', this._settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this.openLauncher());
        Main.wm.addKeybinding('terminal-switcher', this._settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this.openSwitcher());
    }

    openLauncher() {
        if (this._launcher)
            return;
        if (Main.overview.visible)
            Main.overview.hide();
        this._launcher = new Launcher(this._bin);
        this._launcher.connect('destroy', () => {
            this._launcher = null;
        });
        openOnPrimary(this._launcher);
    }

    openSwitcher() {
        if (this._switcher) {
            this._switcher.cycle();
            return;
        }
        if (Main.overview.visible)
            Main.overview.hide();
        this._switcher = new TerminalSwitcher();
        this._switcher.connect('destroy', () => {
            this._switcher = null;
        });
        openOnPrimary(this._switcher);
    }

    disable() {
        this._focus?.destroy();
        this._focus = null;
        this._raiser?.destroy();
        this._raiser = null;
        Main.wm.removeKeybinding('open-launcher');
        Main.wm.removeKeybinding('terminal-switcher');
        this._switcher?.close();
        this._switcher = null;
        this._launcher?.close();
        this._launcher = null;
        this._dockSearch?.destroy();
        this._dockSearch = null;
        this._rounder?.destroy();
        this._rounder = null;
        this._placer?.destroy();
        this._placer = null;
        this._bottomGap?.destroy();
        this._bottomGap = null;
        this._githubPage?.destroy();
        this._githubPage = null;
        this._islands?.destroy();
        this._islands = null;
        this._spotify?.destroy();
        this._spotify = null;
        this._discord?.destroy();
        this._discord = null;
        this._scroll?.destroy();
        this._scroll = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
