/*
 * Reader-III 酒馆扩展入口。
 * 这里只做三件事：记下扩展自己的地址、等酒馆就绪、在空闲时加载主包（dist/reader-iii.ext.js）。
 * 主包有一兆多，不放在酒馆的启动路径上；夜梦助手、分卷导演、Skill、记忆与正文注入槽都在主包里。
 *
 * 扩展菜单「Reader-III」与不带内容的 /yume3 打开夜梦助手；/yume3 带内容时让助手直接回答。
 */
const entry = new URL(import.meta.url);
const base = new URL('.', entry).href;
window.__ReaderIIIBase = base;
window.__ReaderIIIQueue = window.__ReaderIIIQueue || [];

function context() {
  try { return window.SillyTavern?.getContext?.() ?? null; } catch { return null; }
}

function readyApi() {
  /* 主包自己记着正在运行的实例：window.ReaderIII 被别的脚本拿掉或换掉时，以它为准挂回去。 */
  const running = window.__ReaderIIIModules?.runningReaderIII?.();
  if (running?.ready === true && window.ReaderIII !== running) window.ReaderIII = running;
  const api = window.ReaderIII;
  return api?.ready === true && typeof api.agent?.open === 'function' ? api : null;
}

async function getReader() {
  if (!readyApi()) await loadBundle();
  const api = readyApi();
  if (api) return api;
  throw new Error('主包没有初始化成功，请重新安装 Reader-III。');
}

/* 酒馆的生成拦截器（manifest.json 的 generate_interceptor）：导演简报与行为包注入槽的最后一道兜底在这里。 */
window.readerIIISkillInterceptor = async function (chat, contextSize, abort, type) {
  let enabled = false;
  try { enabled = window.localStorage.getItem('reader_iii_skill_before_prompt_v1') === '1'; } catch { /* 当前环境不提供 localStorage */ }
  if (enabled) {
    let timer;
    try {
      await Promise.race([getReader().then(reader => reader.skills?.ready()), new Promise(resolve => { timer = setTimeout(resolve, 15000); })]);
    } catch (error) { console.warn('[ReaderIII] before_prompt', error); }
    finally { clearTimeout(timer); }
  }
  await readyApi()?.prompt?.intercept?.(chat, contextSize, abort, type);
};

async function openAssistant() {
  try {
    const reader = await getReader();
    reader.agent.open('chat');
    return true;
  } catch (error) {
    window.toastr?.warning(error.message || String(error), 'Reader-III');
    return false;
  }
}

function addEntries() {
  const menu = document.getElementById('extensionsMenu');
  if (menu && !document.getElementById('reader-iii-menu')) {
    const item = document.createElement('div');
    item.id = 'reader-iii-menu';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.setAttribute('role', 'button');
    item.innerHTML = '<div class="fa-solid fa-moon extensionsMenuExtensionButton" aria-hidden="true"></div><span>Reader-III</span>';
    item.addEventListener('click', openAssistant);
    menu.appendChild(item);
  }

  try {
    const ctx = context();
    if (ctx?.SlashCommandParser && ctx?.SlashCommand && !window.__ReaderIIISlash) {
      window.__ReaderIIISlash = true;
      ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
        name: 'yume3',
        helpString: '打开 Reader-III 的夜梦助手。带内容时让助手回答，返回它的回答。',
        unnamedArgumentList: [],
        callback: async (_args, text) => {
          const input = String(text ?? '').trim();
          if (!input) { await openAssistant(); return ''; }
          const reader = await getReader();
          const result = await reader.agent.run(input, {});
          return result.answer;
        },
      }));
    }
  } catch (error) {
    console.warn('[ReaderIII] 斜杠命令注册失败', error);
  }
}

let loading;
function loadBundle() {
  if (loading) return loading;
  const bundle = new URL('dist/reader-iii.ext.js', base);
  const version = entry.searchParams.get('v');
  if (version) bundle.searchParams.set('v', version);
  loading = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-reader-iii]');
    const script = existing || document.createElement('script');
    function failed(message) {
      script.remove();
      reject(new Error(message));
    }
    script.addEventListener('load', () => {
      if (readyApi()) resolve();
      else failed('主包没有初始化成功，请检查 Reader-III 扩展文件后重试。');
    }, { once: true });
    script.addEventListener('error', () => failed('未能加载 Reader-III 主包，请检查酒馆连接，再点一次重试。'), { once: true });
    if (!existing) {
      script.src = bundle.href;
      script.dataset.readerIii = '1';
      document.head.appendChild(script);
    }
  }).catch(error => {
    loading = undefined;
    throw error;
  });
  return loading;
}

function start() {
  addEntries();
  const idle = window.requestIdleCallback ?? ((task) => setTimeout(task, 600));
  idle(() => getReader().catch(error => console.warn('[ReaderIII]', error.message)), { timeout: 4000 });
}

const ctx = context();
const types = ctx?.eventTypes ?? ctx?.event_types;
if (ctx?.eventSource && types?.APP_READY) ctx.eventSource.once(types.APP_READY, start);
else start();
