import http from 'node:http';

const XFO = {
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
};

export async function startServer() {
  const logs = [];
  const reports = [];
  const challenged = new Set();
  let loginComplete = false;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (path === '/__log') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ logs, reports }));
      return;
    }
    if (path === '/__reset') {
      logs.length = 0;
      reports.length = 0;
      res.writeHead(204);
      res.end();
      return;
    }
    if (path === '/__report') {
      reports.push(Object.fromEntries(url.searchParams));
      res.writeHead(204);
      res.end();
      return;
    }

    logs.push({ url: req.url, path, headers: { ...req.headers } });

    if (path === '/draft') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<!doctype html><title>/draft</title><textarea id="input"></textarea><a href="/next">Next</a>',
      );
      return;
    }

    if (path === '/login-source') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>${loginComplete ? 'Signed in' : '/login-source'}</title>
        <a id="sign-in" href="/login-flow">Sign in</a>`);
      return;
    }
    if (path === '/login-flow') {
      if (loginComplete) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Signed in</title>');
      } else {
        res.writeHead(302, {
          location: `http://127.0.0.2:${server.address().port}/oauth/authorize?client_id=fixture&response_type=code`,
        });
        res.end();
      }
      return;
    }
    if (path === '/oauth/authorize') {
      res.writeHead(302, { location: '/provider-error' });
      res.end();
      return;
    }
    if (path === '/provider-error') {
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Session expired</title><p>invalid_state</p>');
      return;
    }
    if (path === '/login-complete') {
      loginComplete = true;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Sign-in complete</title>');
      return;
    }

    // ChatGPT と同じ形のログイン。app(127.0.0.1) → 認証(127.0.0.2) → IdP(127.0.0.3) → 認証 → app。
    // state は各サイトの SameSite=Lax Cookie に置く。iframe の中のページが始めた別サイトへの遷移では
    // Cookie が送られず保存もされないので、パネルが遷移し直さないと invalid_state になる。
    const port = server.address().port;
    const app = `http://127.0.0.1:${port}`;
    const auth = `http://127.0.0.2:${port}`;
    const idp = `http://127.0.0.3:${port}`;
    const cookieOf = (name) =>
      (req.headers.cookie ?? '').split(/;\s*/).find((pair) => pair.startsWith(`${name}=`));
    const page = (title, script = '') =>
      `<!doctype html><title>${title}</title><h1>${title}</h1>${script && `<script>${script}</script>`}`;
    if (path === '/state') {
      // 別サイトへの JS の遷移（chatgpt.com → auth.openai.com）
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': 'app_state=s1; Path=/; SameSite=Lax',
      });
      res.end(
        page('SSO app', `setTimeout(() => { location.href = '${auth}/state/authorize'; }, 50);`),
      );
      return;
    }
    if (path === '/state/authorize') {
      res.writeHead(302, {
        location: '/state/log-in',
        'set-cookie': 'login_session=s1; Path=/; SameSite=Lax',
      });
      res.end();
      return;
    }
    if (path === '/state/log-in') {
      // 同じオリジンへの遷移が別サイトへ 302 する（auth.openai.com → Google）
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page('SSO log in', "setTimeout(() => { location.href = '/state/idp'; }, 50);"));
      return;
    }
    if (path === '/state/idp') {
      res.writeHead(302, { location: `${idp}/state/choose` });
      res.end();
      return;
    }
    if (path === '/state/choose') {
      // アカウントを選ぶと、同じオリジンの URL から認証サイトへ 302 で戻る（Google → auth.openai.com）
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page('SSO choose', "setTimeout(() => { location.href = '/state/approve'; }, 50);"));
      return;
    }
    if (path === '/state/approve') {
      res.writeHead(302, { location: `${auth}/state/callback?code=c1` });
      res.end();
      return;
    }
    if (path === '/state/callback') {
      if (cookieOf('login_session') !== 'login_session=s1') {
        res.writeHead(400, { 'content-type': 'text/html' });
        res.end(page('SSO invalid_state'));
        return;
      }
      res.writeHead(302, { location: `${app}/state/done?code=c1` });
      res.end();
      return;
    }
    if (path === '/state/done') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page(cookieOf('app_state') === 'app_state=s1' ? 'SSO signed in' : 'SSO no state'));
      return;
    }

    if (path === '/secfetch') {
      if (req.headers['sec-fetch-dest'] === 'iframe') {
        res.writeHead(403, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Blocked</title><h1>403 iframe</h1>');
      } else {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>SecFetch OK</title><h1>ok</h1>');
      }
      return;
    }

    if (path === '/xfo') {
      res.writeHead(200, { 'content-type': 'text/html', ...XFO });
      res.end('<!doctype html><title>XFO Page</title><h1>xfo</h1>');
      return;
    }

    if (path === '/nested') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Nested</title><iframe src="/xfo${url.search}"></iframe>`);
      return;
    }

    if (path === '/cookie-set') {
      res.writeHead(200, {
        'content-type': 'text/html',
        'set-cookie': [
          'lax=1; Path=/; SameSite=Lax',
          'strict=1; Path=/; SameSite=Strict',
          'httponly=1; Path=/; HttpOnly',
        ],
      });
      res.end('<!doctype html><title>Cookie Set</title>');
      return;
    }

    if (path === '/cookie-check' || path === '/cookie-immediate') {
      const delay = path === '/cookie-immediate' ? 0 : 300;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Cookie Check</title><script>
        const delay = ${delay};
        const report = (phase) => {
          const read = document.cookie;
          fetch('/__report?phase=' + phase + '&read=' + encodeURIComponent(read) +
            '&httponly=' + encodeURIComponent(String(read.includes('httponly'))));
        };
        setTimeout(() => {
          report('before');
          document.cookie = 'written=1; Path=/; SameSite=Lax';
          setTimeout(() => report('after'), 100);
        }, delay);
      </script>`);
      return;
    }

    // Cloudflare と同じく 403 + cf-mitigated で返す。?pass=<id> は 1 回目だけチャレンジを出し、
    // 同じ URL を再読み込みすると通過する
    if (path === '/challenge') {
      const pass = url.searchParams.get('pass');
      if (pass && challenged.has(pass)) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Passed</title><h1>Passed</h1>');
        return;
      }
      if (pass) challenged.add(pass);
      res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
      res.end(
        `<!doctype html><title>Just a moment...</title><div id="challenge-stage"></div>${
          pass ? '<script>setTimeout(() => location.reload(), 300)</script>' : ''
        }`,
      );
      return;
    }

    if (path === '/error403') {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Forbidden</title><h1>403</h1>');
      return;
    }

    if (path === '/spa') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Before SPA</title><h1>spa</h1><script>
        setTimeout(() => { history.pushState({}, '', '/spa/next'); document.title = 'SPA Next'; }, 100);
      </script>`);
      return;
    }

    if (path === '/ua-report') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>UA</title><script>
        fetch('/__report?ua=' + encodeURIComponent(navigator.userAgent) +
          '&mobile=' + encodeURIComponent(String(navigator.userAgentData && navigator.userAgentData.mobile)));
      </script>`);
      return;
    }

    // claude.ai と同じく self と top を比べて iframe の中かを判定する。
    // 比較の順序が逆の場合と、self のほかの使い方が壊れていないかも見る
    if (path === '/frame-check') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>pending</title><script src="/frame-check.js"></script>');
      return;
    }
    if (path === '/frame-check.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end(`const framed = window.self !== window.top;
const reversed = top != self;
const intact = self === window && typeof self.addEventListener === 'function' && self.location.href === location.href;
document.title = [framed ? 'framed' : 'top', reversed ? 'framed' : 'top', intact ? 'ok' : 'broken'].join('|');
`);
      return;
    }

    // パネルのズームはページの devicePixelRatio と表示幅に表れる。
    // ブラウザのズームと同じく、ページの最初のスクリプトより少し遅れて届くことがあり
    // （resize として届く）、そのたびに報告する
    if (path === '/zoom-report') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Zoom</title><script>
        let last = '';
        const report = () => {
          const view = devicePixelRatio + '/' + innerWidth;
          if (view === last) return;
          last = view;
          fetch('/__report?dpr=' + devicePixelRatio + '&width=' + innerWidth);
        };
        report();
        addEventListener('resize', report);
      </script>`);
      return;
    }

    // 強制再読み込みの確認用。/cached.json は 1 時間キャッシュされ、通常の再読み込みでは取得し直さない。
    // fetch() はレンダラーのメモリキャッシュを通らないので、HTTP キャッシュを迂回したかを確かめられる
    if (path === '/cached') {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-cache' });
      res.end(`<!doctype html><title>pending</title><script>
        fetch('/cached.json').then((r) => r.json()).then((data) => { document.title = data.title; });
      </script>`);
      return;
    }
    if (path === '/cached.json') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'public, max-age=3600',
      });
      res.end('{"title":"Cached"}');
      return;
    }

    // フレーム内で別のオリジンへ移ったあとも、パネルが許可した機能（コピーなど）を使えるか
    if (path === '/policy-hop') {
      res.writeHead(302, { location: `http://127.0.0.2:${server.address().port}/policy-report` });
      res.end();
      return;
    }
    if (path === '/policy-report') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Policy</title><script>
        fetch('http://127.0.0.1:${server.address().port}/__report?clipboard=' +
          document.featurePolicy.allowsFeature('clipboard-write'));
      </script>`);
      return;
    }

    if (path === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Slow</title>');
      }, 800);
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>${path}</title><h1>${path}</h1>`);
  });

  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    logs,
    reports,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}
