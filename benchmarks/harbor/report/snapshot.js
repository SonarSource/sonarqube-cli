(() => {
  const tools = document.querySelector('.mast-tools');
  if (!tools) return;
  const LABEL = 'Download snapshot';
  const button = document.createElement('button');
  button.className = 'theme-btn';
  button.type = 'button';
  button.textContent = LABEL;
  tools.prepend(button);

  const displayedHtml = (doc) =>
    '<!doctype html>' +
    doc.documentElement.outerHTML
      .replace(/<script[\s\S]*?<\/script>/g, '')
      .replace(/<button class="theme-btn"[^>]*>(Download snapshot|Snapshot [^<]*)<\/button>/, '');

  const save = (html, name) => {
    const link = document.createElement('a');
    const href = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    link.href = href;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  };

  const getJSON = async (path) => {
    const response = await fetch(path);
    if (!response.ok) throw new Error('Cannot read ' + path);
    return response.json();
  };

  const renderedPage = (url) =>
    new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:absolute;left:-9999px;width:1200px;height:800px';
      frame.src = url;
      document.body.append(frame);
      const startedAt = Date.now();
      const poll = setInterval(() => {
        const app = frame.contentDocument && frame.contentDocument.getElementById('app');
        const text = app ? app.textContent.trim() : '';
        const failed =
          app && app.children.length === 1 && app.firstElementChild.classList.contains('empty');
        if (failed) {
          clearInterval(poll);
          frame.remove();
          reject(new Error(text + ' (' + url + ')'));
        } else if (text && !text.startsWith('Loading')) {
          clearInterval(poll);
          const html = displayedHtml(frame.contentDocument);
          frame.remove();
          resolve(html);
        } else if (Date.now() - startedAt > 20000) {
          clearInterval(poll);
          frame.remove();
          reject(new Error('The page did not render: ' + url));
        }
      }, 150);
    });

  const runAll = async (jobs, size, onProgress) => {
    let next = 0;
    let done = 0;
    let failure = null;
    await Promise.all(
      Array.from({ length: size }, async () => {
        while (!failure && next < jobs.length) {
          try {
            await jobs[next++]();
          } catch (error) {
            failure = failure || error;
            return;
          }
          onProgress(++done, jobs.length);
        }
      }),
    );
    if (failure) throw failure;
  };

  const viewer = (pages, start) => {
    const data = JSON.stringify(pages).replace(/<\/script/gi, '<\\/script');
    return (
      '<!doctype html><html><head><meta charset="utf-8"><title>Harbor snapshot</title>' +
      '<style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style></head>' +
      '<body><iframe id="f"></iframe><script>' +
      'const P=' + data + ';const START=' + JSON.stringify(start) + ';' +
      'const f=document.getElementById("f");' +
      'const show=k=>{if(P[k])f.srcdoc=P[k];};' +
      'f.addEventListener("load",()=>{f.contentDocument.addEventListener("click",e=>{' +
      'const a=e.target.closest("a");if(!a)return;const h=a.getAttribute("href")||"";if(h.startsWith("#"))return;' +
      'if(/^[a-z][a-z0-9+.-]*:/i.test(h)){a.target="_blank";return;}' +
      'e.preventDefault();const u=new URL(h,"http://x/");const q=u.searchParams;' +
      'if(u.pathname.endsWith("/trial.html"))show("trial|"+q.get("run")+"|"+q.get("trial"));' +
      'else if(u.pathname.endsWith("/run.html"))show("run|"+q.get("run"));' +
      'else if(u.pathname.endsWith("/")||u.pathname.endsWith("/index.html"))show(P.home?"home":START);});});' +
      'show(START);' +
      '<\/script></body></html>'
    );
  };

  const trialsOf = async (id) => {
    try {
      return (await getJSON('runs/' + encodeURIComponent(id) + '/run.json')).trials;
    } catch {
      await getJSON('references/' + encodeURIComponent(id) + '.json');
      return [];
    }
  };

  const snapshot = async () => {
    const params = new URLSearchParams(location.search);
    const onRun = location.pathname.endsWith('/run.html') && params.get('run');
    const onHome = location.pathname.endsWith('/') || location.pathname.endsWith('/index.html');
    if (!onRun && !onHome) {
      const page = location.pathname.split('/').pop().replace('.html', '');
      save(displayedHtml(document), page + '-snapshot.html');
      return;
    }
    const pages = {};
    let runIds;
    let start;
    if (onHome) {
      const index = await getJSON('index.json');
      runIds = [index.reference, ...index.recent].filter(Boolean);
      pages.home = displayedHtml(document);
      start = 'home';
    } else {
      runIds = [params.get('run')];
      start = 'run|' + runIds[0];
      pages[start] = displayedHtml(document);
    }
    const jobs = [];
    for (const id of runIds) {
      const trials = await trialsOf(id);
      if (onHome) {
        jobs.push(async () => {
          pages['run|' + id] = await renderedPage('run.html?run=' + encodeURIComponent(id));
        });
      }
      for (const trial of trials) {
        jobs.push(async () => {
          pages['trial|' + id + '|' + trial.id] = await renderedPage(
            'trial.html?run=' + encodeURIComponent(id) + '&trial=' + encodeURIComponent(trial.id),
          );
        });
      }
    }
    await runAll(jobs, 4, (done, total) => {
      button.textContent = 'Snapshot ' + done + '/' + total;
    });
    save(viewer(pages, start), (onHome ? 'harbor' : 'run-' + runIds[0]) + '-snapshot.html');
  };

  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await snapshot();
    } catch (error) {
      alert('Snapshot failed: ' + error.message);
    } finally {
      button.disabled = false;
      button.textContent = LABEL;
    }
  });
})();
