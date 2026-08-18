/**
 * dsh-check-version browser half.
 *
 * Registers a "Check version" action in the Web Settings header. Clicking it
 * calls the host endpoint added by index.js, then displays whether the local
 * installation is up to date with the latest GitHub release. When an update
 * is available, an "Update now" button appears; clicking it streams the
 * self-update pipeline (download → extract → overlay → install → build →
 * restart) and shows progress until the server comes back up.
 *
 * This file is intentionally dependency-light: it only requires React and uses
 * the Cordis services already available in the browser runtime (slots, locale).
 */

window.__ModuleLoader__.load({
  id: 'dsh-check-version',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = 'checkVersion';

    const zh = {
      check: '检查版本',
      checking: '检查中…',
      upToDate: '已是最新版本：',
      outdated: '发现新版本：',
      error: '检查失败',
      update: '立即更新',
      updating: '更新中…',
      updateConfirm: '即将下载最新源码并覆盖当前安装，更新完成后服务会自动重启。确定继续吗？',
      restarting: '更新完成，服务正在重启（安装依赖并构建可能需要几分钟）…',
      updated: '已更新到版本：',
      updateError: '更新失败',
    };

    const en = {
      check: 'Check version',
      checking: 'Checking…',
      upToDate: 'Up to date:',
      outdated: 'Update available:',
      error: 'Check failed',
      update: 'Update now',
      updating: 'Updating…',
      updateConfirm: 'This will download the latest source and replace the current installation; the service will restart when finished. Continue?',
      restarting: 'Update complete — restarting the service (installing dependencies and building may take a few minutes)…',
      updated: 'Updated to version:',
      updateError: 'Update failed',
    };

    function CheckVersionAction({ t }) {
      const [view, setView] = useState({ status: 'idle' });
      const pollRef = useRef(null);
      const logsRef = useRef([]);

      const stopPolling = useCallback(() => {
        if (pollRef.current) {
          clearInterval(pollRef.current);
          pollRef.current = null;
        }
      }, []);
      useEffect(() => stopPolling, [stopPolling]);

      const check = useCallback(async () => {
        setView({ status: 'checking' });
        try {
          const response = await fetch('/api/dsh-check-version', {
            headers: { Accept: 'application/json' },
          });
          const text = await response.text();
          let data = {};
          try {
            data = JSON.parse(text);
          } catch {
            // Keep the HTTP error below.
          }
          if (!response.ok || data.error) {
            throw new Error(data.error || `HTTP ${response.status}`);
          }
          setView({ status: 'checked', data });
        } catch (error) {
          setView({
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }, []);

      const waitForServer = useCallback(() => {
        stopPolling();
        pollRef.current = setInterval(async () => {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 5000);
            const response = await fetch('/api/dsh-check-version', {
              headers: { Accept: 'application/json' },
              signal: controller.signal,
            });
            clearTimeout(timer);
            if (!response.ok) return;
            const data = await response.json();
            if (!data || data.error) return;
            stopPolling();
            setView({ status: 'checked', data, updated: true });
          } catch {
            // Server not up yet; keep polling.
          }
        }, 3000);
      }, [stopPolling]);

      const update = useCallback(async () => {
        if (!window.confirm(t('updateConfirm'))) return;
        logsRef.current = [];
        setView({ status: 'updating', percent: 0, message: t('updating'), logs: [] });
        try {
          const response = await fetch('/api/dsh-check-version/update', { method: 'POST' });
          if (!response.ok) {
            const text = await response.text().catch(() => '');
            let message = `HTTP ${response.status}`;
            try {
              const data = JSON.parse(text);
              if (data.error) message = data.error;
            } catch {
              // Keep the status-based message.
            }
            throw new Error(message);
          }
          if (!response.body) throw new Error('更新失败：响应没有内容');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let terminal = null;
          for (;;) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, newline).trim();
              buffer = buffer.slice(newline + 1);
              if (!line) continue;
              let event = null;
              try {
                event = JSON.parse(line);
              } catch {
                continue;
              }
              if (event.type === 'step' || event.type === 'progress') {
                setView((prev) => prev.status === 'updating'
                  ? { ...prev, percent: event.percent ?? prev.percent, message: event.message ?? prev.message }
                  : prev);
              } else if (event.type === 'log') {
                logsRef.current = [...logsRef.current.slice(-199), `${event.stream || 'update'}: ${event.line}`];
                setView((prev) => prev.status === 'updating'
                  ? { ...prev, logs: logsRef.current.slice(-6) }
                  : prev);
              } else if (event.type === 'error') {
                terminal = { kind: 'error', message: event.message };
                break;
              } else if (event.type === 'done') {
                terminal = { kind: 'done', message: event.message };
                break;
              } else if (event.type === 'restart') {
                terminal = { kind: 'restart', logPath: event.logPath };
                break;
              }
            }
            if (terminal || done) break;
          }
          if (terminal?.kind === 'error') {
            setView({ status: 'updateError', message: terminal.message });
            return;
          }
          if (terminal?.kind === 'restart') {
            setView({ status: 'restarting', logPath: terminal.logPath });
            waitForServer();
            return;
          }
          setView({ status: 'updated', message: terminal?.message || t('updated') });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/failed to fetch|terminated|network|abort|fetch/i.test(message)) {
            // The connection dropped mid-stream: the server is likely restarting.
            setView({ status: 'restarting', logPath: null });
            waitForServer();
            return;
          }
          setView({ status: 'updateError', message });
        }
      }, [t, waitForServer]);

      const statusStyle = {
        marginLeft: '8px',
        fontSize: '12px',
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-secondary, #6b7280)',
      };

      const errorStyle = {
        ...statusStyle,
        color: 'var(--dsw-alias-state-error-primary, #dc2626)',
      };

      const busy = view.status === 'checking' || view.status === 'updating' || view.status === 'restarting';

      let statusNode = null;
      if (view.status === 'checked') {
        if (view.updated) {
          statusNode = React.createElement(
            'span',
            { role: 'status', style: statusStyle },
            `✓ ${t('updated')} ${view.data?.current?.version ?? ''}`,
          );
        } else if (view.data) {
          const message = view.data.outdated
            ? `${t('outdated')} ${view.data.current.version} → ${view.data.latest.version}`
            : `${t('upToDate')} ${view.data.current.version}`;
          statusNode = React.createElement(
            'span',
            { role: 'status', style: statusStyle },
            message,
          );
        }
      } else if (view.status === 'error') {
        statusNode = React.createElement(
          'span',
          { role: 'alert', style: errorStyle },
          `${t('error')}：${view.message}`,
        );
      } else if (view.status === 'updateError') {
        statusNode = React.createElement(
          'span',
          { role: 'alert', style: errorStyle },
          `${t('updateError')}：${view.message}`,
        );
      } else if (view.status === 'updated') {
        statusNode = React.createElement(
          'span',
          { role: 'status', style: statusStyle },
          view.message || t('updated'),
        );
      }

      let progressNode = null;
      if (view.status === 'updating') {
        const barStyle = {
          width: '140px',
          height: '6px',
          borderRadius: '3px',
          background: 'var(--dsw-alias-fill-quaternary, #e5e7eb)',
          overflow: 'hidden',
        };
        const fillStyle = {
          height: '100%',
          width: `${view.percent || 0}%`,
          background: 'var(--dsw-alias-accent-primary, #2563eb)',
          transition: 'width 0.2s ease',
        };
        const bar = React.createElement(
          'div',
          { style: barStyle },
          React.createElement('div', { style: fillStyle }),
        );
        const text = React.createElement(
          'span',
          { style: { ...statusStyle, marginLeft: '6px' } },
          view.message || t('updating'),
        );
        progressNode = React.createElement(
          'div',
          { style: { display: 'block', marginLeft: '8px', maxWidth: '440px', minWidth: '220px' } },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center' } }, bar, text),
          view.logs && view.logs.length > 0
            ? React.createElement(
                'div',
                {
                  style: {
                    marginTop: '4px',
                    fontFamily: 'monospace',
                    fontSize: '11px',
                    lineHeight: '15px',
                    color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    maxHeight: '72px',
                    overflowY: 'auto',
                  },
                },
                view.logs.map((line, index) => React.createElement('div', { key: index }, line)),
              )
            : null,
        );
      } else if (view.status === 'restarting') {
        progressNode = React.createElement(
          'div',
          { style: { display: 'block', marginLeft: '8px' } },
          React.createElement(
            'span',
            { role: 'status', style: statusStyle },
            t('restarting'),
          ),
          view.logPath
            ? React.createElement(
                'div',
                { style: { ...statusStyle, marginTop: '2px', wordBreak: 'break-all' } },
                `日志：${view.logPath}`,
              )
            : null,
        );
      }

      const showUpdateButton = view.status === 'checked' && !view.updated && Boolean(view.data?.outdated);

      return React.createElement(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center' } },
        React.createElement(
          'div',
          { style: { display: 'inline-flex', alignItems: 'center', gap: '8px' } },
          React.createElement(
            'button',
            {
              type: 'button',
              disabled: busy,
              onClick: check,
            },
            view.status === 'checking' ? t('checking') : t('check'),
          ),
          showUpdateButton
            ? React.createElement(
                'button',
                {
                  type: 'button',
                  disabled: busy,
                  onClick: update,
                  style: {
                    borderColor: 'var(--dsw-alias-accent-primary, #2563eb)',
                    color: 'var(--dsw-alias-accent-primary, #2563eb)',
                  },
                },
                t('update'),
              )
            : null,
        ),
        statusNode,
        progressNode,
      );
    }

    /**
     * Required browser services. `slots.inject` defers each contribution
     * until the Settings shell has declared the corresponding slot.
     */
    const inject = ['slots', 'locale'];

    /**
     * Browser plugin entry.
     * @param ctx - browser client context.
     */
    function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(NS, { zh, en }),
        'dsh-check-version: dictionaries',
      );

      const t = ctx.locale.bind(NS);
      // Header action: appears next to "Open configuration file".
      ctx.slots.inject('settings.action', () => ctx.slots.register({
        name: 'settings.action',
        id: 'check-version',
        order: 20,
        locale: NS,
      }, CheckVersionAction));
      // Fallback / additional entry: also appears in General settings.
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name: 'settings.general.item',
        id: 'check-version',
        order: 20,
        locale: NS,
      }, CheckVersionAction));
    }

    exports.NS = NS;
    exports.apply = apply;
    exports.inject = inject;

    return module.exports;
  },
});
