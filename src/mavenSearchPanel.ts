import * as vscode from 'vscode';
import * as https from 'https';

interface MavenArtifact {
  id: string;
  g: string;
  a: string;
  latestVersion: string;
  repositoryId: string;
  p: string;
  timestamp: number;
  versionCount: number;
  text: string[];
  ec: string[];
}

interface MavenSearchResponse {
  response: {
    numFound: number;
    start: number;
    docs: MavenArtifact[];
  };
}

interface SearchParams {
  keyword: string;
  groupId: string;
  artifactId: string;
  packaging: string;
  page: number;         // 0-based
  pageSize: number;
}

interface SearchResult {
  docs: MavenArtifact[];
  numFound: number;
  start: number;
}

export class MavenSearchPanel {
  public static currentPanel: MavenSearchPanel | undefined;
  private static readonly viewType = 'mavenSearch';

  private readonly _panel: vscode.WebviewPanel;
  private readonly _extensionUri: vscode.Uri;
  private _editor: vscode.TextEditor | undefined;
  private _disposables: vscode.Disposable[] = [];

  public static createOrShow(extensionUri: vscode.Uri, editor: vscode.TextEditor | undefined) {
    const column = vscode.ViewColumn.Beside;
    if (MavenSearchPanel.currentPanel) {
      MavenSearchPanel.currentPanel._panel.reveal(column);
      MavenSearchPanel.currentPanel._editor = editor;
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      MavenSearchPanel.viewType,
      '🔍 Maven 依赖搜索',
      column,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [extensionUri] }
    );
    MavenSearchPanel.currentPanel = new MavenSearchPanel(panel, extensionUri, editor);
  }

  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, editor: vscode.TextEditor | undefined) {
    this._panel = panel;
    this._extensionUri = extensionUri;
    this._editor = editor;
    this._update();
    this._panel.onDidDispose(() => this.dispose(), null, this._disposables);

    this._panel.webview.onDidReceiveMessage(async (message) => {
      switch (message.command) {
        case 'search':
          await this._handleSearch(message.params as SearchParams);
          break;
        case 'getVersions':
          await this._handleGetVersions(message.groupId, message.artifactId);
          break;
        case 'insert':
          await this._handleInsert(message.groupId, message.artifactId, message.version);
          break;
        case 'copyToClipboard':
          await vscode.env.clipboard.writeText(message.text);
          vscode.window.showInformationMessage('✅ 已复制到剪贴板');
          break;
      }
    }, null, this._disposables);
  }

  // ─── 搜索处理 ───────────────────────────────────────────────
  private async _handleSearch(params: SearchParams) {
    const { keyword, groupId, artifactId, packaging, page, pageSize } = params;

    // 至少需要一个搜索条件
    if (!keyword.trim() && !groupId.trim() && !artifactId.trim()) {
      this._panel.webview.postMessage({ command: 'searchResults', docs: [], numFound: 0, start: 0, params });
      return;
    }

    try {
      const result = await this._searchMavenCentral(params);
      this._panel.webview.postMessage({ command: 'searchResults', ...result, params });
    } catch (error) {
      this._panel.webview.postMessage({
        command: 'searchError',
        message: `搜索失败: ${error instanceof Error ? error.message : '网络错误，请检查连接后重试'}`
      });
    }
  }

  // ─── 版本列表 ────────────────────────────────────────────────
  private async _handleGetVersions(groupId: string, artifactId: string) {
    try {
      const versions = await this._getArtifactVersions(groupId, artifactId);
      this._panel.webview.postMessage({ command: 'versionsResult', groupId, artifactId, versions });
    } catch (error) {
      this._panel.webview.postMessage({
        command: 'versionsError',
        message: `获取版本失败: ${error instanceof Error ? error.message : '未知错误'}`
      });
    }
  }

  // ─── 插入依赖 ────────────────────────────────────────────────
  private async _handleInsert(groupId: string, artifactId: string, version: string) {
    const activeEditor = vscode.window.activeTextEditor;
    const targetEditor = activeEditor || this._editor;
    if (!targetEditor) {
      vscode.window.showErrorMessage('❌ 未找到活跃的编辑器，请先点击目标文件');
      return;
    }
    const dependencyXml = this._buildDependencyXml(groupId, artifactId, version);
    await targetEditor.edit((eb) => eb.insert(targetEditor.selection.active, dependencyXml));
    vscode.window.showInformationMessage(`✅ 已插入依赖: ${groupId}:${artifactId}:${version}`);
    this._panel.webview.postMessage({ command: 'insertSuccess' });
  }

  private _buildDependencyXml(groupId: string, artifactId: string, version: string): string {
    return `<dependency>\n    <groupId>${groupId}</groupId>\n    <artifactId>${artifactId}</artifactId>\n    <version>${version}</version>\n</dependency>\n`;
  }

  // ─── 构造 Solr 查询字符串 ────────────────────────────────────
  private _buildQuery(params: SearchParams): string {
    const parts: string[] = [];

    if (params.groupId.trim()) {
      // groupId 支持通配符：末尾自动补 *
      const g = params.groupId.trim();
      parts.push(`g:${g.endsWith('*') ? g : g + '*'}`);
    }

    if (params.artifactId.trim()) {
      const a = params.artifactId.trim();
      parts.push(`a:${a.endsWith('*') ? a : a + '*'}`);
    }

    if (params.keyword.trim()) {
      // 自由关键词：用通配符展开，让 spring-boot 也能匹配 spring-boot-starter-*
      const kw = params.keyword.trim();
      // 如果关键词本身不含通配符，则在末尾追加 * 实现前缀模糊
      const wildcardKw = kw.endsWith('*') ? kw : kw + '*';
      parts.push(`(a:${wildcardKw} OR g:${wildcardKw})`);
    }

    if (params.packaging.trim() && params.packaging !== 'any') {
      parts.push(`p:${params.packaging.trim()}`);
    }

    return parts.join(' AND ');
  }

  // ─── 调用 Maven Central API ──────────────────────────────────
  private _searchMavenCentral(params: SearchParams): Promise<SearchResult> {
    return new Promise((resolve, reject) => {
      const query = this._buildQuery(params);
      const start = params.page * params.pageSize;
      const url = `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(query)}&rows=${params.pageSize}&start=${start}&wt=json`;

      const req = https.get(url, {
        headers: { 'User-Agent': 'VSCode-Maven-Search-Plugin/0.1.0', 'Accept': 'application/json' },
        timeout: 12000
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed: MavenSearchResponse = JSON.parse(data);
            resolve({
              docs: parsed.response?.docs || [],
              numFound: parsed.response?.numFound || 0,
              start: parsed.response?.start || 0
            });
          } catch { reject(new Error('解析响应数据失败')); }
        });
      });
      req.on('error', (err) => reject(new Error(`网络请求失败: ${err.message}`)));
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时，请检查网络连接')); });
    });
  }

  private _getArtifactVersions(groupId: string, artifactId: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const url = `https://search.maven.org/solrsearch/select?q=g:${encodeURIComponent(groupId)}+AND+a:${encodeURIComponent(artifactId)}&core=gav&rows=50&wt=json`;
      const req = https.get(url, {
        headers: { 'User-Agent': 'VSCode-Maven-Search-Plugin/0.1.0', 'Accept': 'application/json' },
        timeout: 10000
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const versions = (parsed.response?.docs || []).map((d: any) => d.v).filter(Boolean);
            resolve(versions);
          } catch { reject(new Error('解析版本数据失败')); }
        });
      });
      req.on('error', (err) => reject(new Error(`网络请求失败: ${err.message}`)));
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    });
  }

  // ─── Webview HTML ────────────────────────────────────────────
  private _update() { this._panel.webview.html = this._getHtmlContent(); }

  private _getHtmlContent(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Maven 依赖搜索</title>
<style>
:root {
  --bg:          var(--vscode-editor-background,      #1e1e1e);
  --fg:          var(--vscode-editor-foreground,      #d4d4d4);
  --border:      var(--vscode-panel-border,           #3c3c3c);
  --input-bg:    var(--vscode-input-background,       #3c3c3c);
  --input-bd:    var(--vscode-input-border,           #555);
  --input-fg:    var(--vscode-input-foreground,       #cccccc);
  --ph:          var(--vscode-input-placeholderForeground, #888);
  --btn-bg:      var(--vscode-button-background,      #0e639c);
  --btn-fg:      var(--vscode-button-foreground,      #ffffff);
  --btn-hov:     var(--vscode-button-hoverBackground, #1177bb);
  --btn2-bg:     var(--vscode-button-secondaryBackground, #3a3a3a);
  --btn2-fg:     var(--vscode-button-secondaryForeground, #cccccc);
  --list-hov:    var(--vscode-list-hoverBackground,   #2a2d2e);
  --list-act:    var(--vscode-list-activeSelectionBackground, #094771);
  --list-act-fg: var(--vscode-list-activeSelectionForeground, #ffffff);
  --badge-bg:    var(--vscode-badge-background,       #4d4d4d);
  --badge-fg:    var(--vscode-badge-foreground,       #ffffff);
  --focus:       var(--vscode-focusBorder,            #007fd4);
  --desc:        var(--vscode-descriptionForeground,  #9e9e9e);
  --err-fg:      var(--vscode-errorForeground,        #f48771);
  --sidebar:     var(--vscode-sideBar-background,     var(--bg));
  --sidebar-tit: var(--vscode-sideBarTitle-foreground,#bbbbbb);
  --tag-green:   #16825d;
  --tag-blue:    #0e639c;
  --tag-orange:  #8a5719;
}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--fg);font-family:var(--vscode-font-family,'Segoe UI',system-ui,sans-serif);font-size:13px;height:100vh;display:flex;flex-direction:column;overflow:hidden}

/* ── 搜索头部 ── */
.search-header{padding:10px 14px 8px;border-bottom:1px solid var(--border);background:var(--sidebar);flex-shrink:0}
.search-title{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--sidebar-tit);margin-bottom:8px}

/* 主搜索行 */
.search-row{display:flex;gap:6px;align-items:center;margin-bottom:6px}
.input-icon-wrap{flex:1;position:relative}
.input-icon-wrap .ico{position:absolute;left:8px;top:50%;transform:translateY(-50%);color:var(--ph);pointer-events:none}
input[type=text],select{background:var(--input-bg);border:1px solid var(--input-bd);border-radius:4px;color:var(--input-fg);font-size:12px;outline:none;transition:border-color .15s}
input[type=text]:focus,select:focus{border-color:var(--focus)}
input[type=text]::placeholder{color:var(--ph)}
#mainInput{width:100%;padding:6px 10px 6px 28px;font-size:13px}

.btn{padding:5px 11px;border:none;border-radius:4px;cursor:pointer;font-size:12px;font-family:inherit;transition:opacity .15s,background .15s;white-space:nowrap}
.btn:hover{opacity:.87} .btn:active{transform:scale(.97)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn-primary{background:var(--btn-bg);color:var(--btn-fg);font-weight:600}
.btn-primary:hover{background:var(--btn-hov)}
.btn-secondary{background:var(--btn2-bg);color:var(--btn2-fg)}
.btn-sm{padding:3px 8px;font-size:11px}

/* 高级搜索折叠 */
.adv-toggle{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--desc);cursor:pointer;user-select:none;width:fit-content;padding:2px 0}
.adv-toggle:hover{color:var(--fg)}
.adv-arrow{transition:transform .2s;font-size:10px}
.adv-arrow.open{transform:rotate(90deg)}

.adv-panel{display:none;margin-top:8px;padding:8px 10px;background:var(--input-bg);border:1px solid var(--border);border-radius:4px;animation:fadeIn .15s}
.adv-panel.open{display:block}
@keyframes fadeIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}

.adv-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.field-label{font-size:10px;color:var(--desc);margin-bottom:3px;text-transform:uppercase;letter-spacing:.04em}
.adv-grid input[type=text]{width:100%;padding:4px 8px}
.adv-grid select{width:100%;padding:4px 8px;appearance:none}
.adv-actions{display:flex;gap:6px;margin-top:8px;justify-content:flex-end}

/* ── 主区域 ── */
.main-area{display:flex;flex:1;overflow:hidden}

/* 结果面板 */
.results-panel{width:46%;min-width:180px;border-right:1px solid var(--border);display:flex;flex-direction:column;overflow:hidden}
.panel-header{padding:5px 10px;font-size:11px;color:var(--desc);border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;gap:6px;flex-shrink:0;min-height:28px}
.results-list{flex:1;overflow-y:auto;scrollbar-width:thin}
.results-list::-webkit-scrollbar{width:5px}
.results-list::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}

/* 结果条目 */
.result-item{padding:8px 10px;border-bottom:1px solid var(--border);cursor:pointer;transition:background .1s}
.result-item:hover{background:var(--list-hov)}
.result-item.active{background:var(--list-act);color:var(--list-act-fg)}
.result-item.active .artifact-id{color:var(--list-act-fg)}
.result-item.active .group-id{color:rgba(255,255,255,.7)}
.result-item.active .badge{background:rgba(255,255,255,.18);color:#fff}
.artifact-id{font-weight:600;font-size:13px;color:var(--vscode-textLink-foreground,#4daafc);margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.group-id{font-size:11px;color:var(--desc);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-bottom:4px}
.meta-row{display:flex;gap:4px;flex-wrap:wrap}
.badge{display:inline-block;padding:1px 6px;border-radius:10px;font-size:10px;font-weight:500;background:var(--badge-bg);color:var(--badge-fg)}
.badge.ver{background:var(--tag-green);color:#fff}
.badge.cnt{background:var(--tag-blue);color:#fff}
.badge.pkg{background:var(--tag-orange);color:#fff}

/* 分页 */
.pagination{display:flex;align-items:center;gap:4px;padding:5px 8px;border-top:1px solid var(--border);flex-shrink:0;flex-wrap:wrap;justify-content:center}
.page-info{font-size:11px;color:var(--desc);flex:1;white-space:nowrap}
.page-btn{padding:3px 7px;background:var(--input-bg);border:1px solid var(--border);border-radius:3px;color:var(--fg);cursor:pointer;font-size:11px;transition:background .1s}
.page-btn:hover{background:var(--list-hov)}
.page-btn:disabled{opacity:.4;cursor:not-allowed}
.page-btn.current{background:var(--btn-bg);color:#fff;border-color:var(--btn-bg)}
.page-input-wrap{display:flex;align-items:center;gap:3px;font-size:11px}
#pageJump{width:38px;padding:2px 4px;text-align:center;background:var(--input-bg);border:1px solid var(--input-bd);border-radius:3px;color:var(--fg);font-size:11px}

/* 详情面板 */
.detail-panel{flex:1;display:flex;flex-direction:column;overflow:hidden}
.detail-content{flex:1;overflow-y:auto;padding:12px;scrollbar-width:thin}
.detail-content::-webkit-scrollbar{width:5px}
.detail-content::-webkit-scrollbar-thumb{background:var(--border);border-radius:3px}
.detail-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;color:var(--desc);text-align:center;gap:10px}
.detail-empty svg{opacity:.25}
.detail-section{margin-bottom:14px}
.detail-label{font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:var(--desc);margin-bottom:4px}
.detail-value{font-family:var(--vscode-editor-font-family,'Consolas',monospace);font-size:12px;padding:4px 8px;background:var(--input-bg);border-radius:3px;border:1px solid var(--border);word-break:break-all}
.detail-value.large{font-size:14px;font-weight:600;color:var(--vscode-textLink-foreground,#4daafc)}
.xml-preview{font-family:var(--vscode-editor-font-family,'Consolas',monospace);font-size:12px;padding:10px;background:var(--vscode-textBlockQuote-background,rgba(0,0,0,.25));border:1px solid var(--border);border-left:3px solid var(--btn-bg);border-radius:3px;white-space:pre;overflow-x:auto;line-height:1.7}
.xml-tag{color:#569cd6} .xml-value{color:#ce9178}
select{width:100%;padding:5px 8px;appearance:none}
.action-bar{display:flex;gap:6px;flex-wrap:wrap}
.btn-insert{flex:1;background:var(--btn-bg);color:var(--btn-fg);font-weight:600}
.btn-insert:hover{background:var(--btn-hov)}
.divider{height:1px;background:var(--border);margin:10px 0}

/* 状态栏 */
.status-bar{padding:4px 12px;font-size:11px;color:var(--desc);border-top:1px solid var(--border);display:flex;align-items:center;gap:6px;flex-shrink:0}
.spinner{width:11px;height:11px;border:2px solid var(--border);border-top-color:var(--btn-bg);border-radius:50%;animation:spin .6s linear infinite;flex-shrink:0}
@keyframes spin{to{transform:rotate(360deg)}}
.error-msg{color:var(--err-fg);padding:10px 12px;background:rgba(244,135,113,.08);border:1px solid var(--err-fg);border-radius:4px;margin:8px;font-size:12px}
.empty-hint{text-align:center;padding:30px 12px;color:var(--desc);font-size:12px;line-height:1.9}
.highlight{background:rgba(255,213,79,.22);color:#ffd54f;border-radius:2px;padding:0 1px}
</style>
</head>
<body>

<!-- ===== 搜索头部 ===== -->
<div class="search-header">
  <div class="search-title">🔍 Maven 依赖搜索</div>

  <!-- 主搜索行 -->
  <div class="search-row">
    <div class="input-icon-wrap">
      <svg class="ico" width="13" height="13" viewBox="0 0 16 16" fill="currentColor">
        <path d="M6.5 1a5.5 5.5 0 1 0 3.8 9.5l3.1 3.1.7-.7-3.1-3.1A5.5 5.5 0 0 0 6.5 1zm0 1a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9z"/>
      </svg>
      <input type="text" id="mainInput" placeholder="关键词 / groupId / artifactId…" autocomplete="off"/>
    </div>
    <button class="btn btn-primary" id="searchBtn" onclick="doSearch()">搜索</button>
    <button class="btn btn-secondary btn-sm" onclick="clearAll()" title="清空">✕</button>
  </div>

  <!-- 高级搜索折叠 -->
  <div class="adv-toggle" onclick="toggleAdv()" id="advToggle">
    <span class="adv-arrow" id="advArrow">▶</span>
    <span>高级搜索</span>
  </div>
  <div class="adv-panel" id="advPanel">
    <div class="adv-grid">
      <div>
        <div class="field-label">Group ID</div>
        <input type="text" id="advGroup" placeholder="e.g. org.springframework*" autocomplete="off"/>
      </div>
      <div>
        <div class="field-label">Artifact ID</div>
        <input type="text" id="advArtifact" placeholder="e.g. spring-boot*" autocomplete="off"/>
      </div>
      <div>
        <div class="field-label">每页条数</div>
        <select id="advPageSize">
          <option value="10">10 条/页</option>
          <option value="20" selected>20 条/页</option>
          <option value="50">50 条/页</option>
        </select>
      </div>
      <div>
        <div class="field-label">Packaging</div>
        <select id="advPkg">
          <option value="any">任意</option>
          <option value="jar">jar</option>
          <option value="pom">pom</option>
          <option value="war">war</option>
          <option value="aar">aar</option>
        </select>
      </div>
    </div>
    <div class="adv-actions">
      <button class="btn btn-secondary btn-sm" onclick="clearAdv()">清空高级条件</button>
    </div>
  </div>
</div>

<!-- ===== 主区域 ===== -->
<div class="main-area">
  <!-- 左: 结果列表 -->
  <div class="results-panel">
    <div class="panel-header">
      <span id="resultCount">搜索结果</span>
    </div>
    <div class="results-list" id="resultsList">
      <div class="empty-hint">输入关键词或展开高级搜索<br>连接 Maven 中央仓库检索依赖</div>
    </div>
    <!-- 分页控件 -->
    <div class="pagination" id="pagination" style="display:none">
      <button class="page-btn" id="btnPrev" onclick="goPage(currentPage-1)">‹ 上页</button>
      <div id="pageNums" style="display:flex;gap:3px;flex-wrap:wrap;justify-content:center"></div>
      <button class="page-btn" id="btnNext" onclick="goPage(currentPage+1)">下页 ›</button>
      <div class="page-input-wrap">
        <span>跳至</span>
        <input type="text" id="pageJump" placeholder="页"/>
        <button class="page-btn btn-sm" onclick="jumpPage()">GO</button>
      </div>
    </div>
  </div>

  <!-- 右: 详情面板 -->
  <div class="detail-panel">
    <div class="panel-header"><span>依赖详情</span></div>
    <div class="detail-content" id="detailContent">
      <div class="detail-empty">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor">
          <path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>
        </svg>
        <div>点击左侧结果查看详情</div>
      </div>
    </div>
  </div>
</div>

<!-- 状态栏 -->
<div class="status-bar" id="statusBar">
  <span id="statusText">就绪</span>
</div>

<script>
const vscode = acquireVsCodeApi();

// ── 状态 ──
let searchResults = [];
let selectedIndex = -1;
let searchDebounce = null;
let currentPage = 0;
let totalPages = 0;
let numFound = 0;
let lastParams = null;

// ── 工具 ──
function escHtml(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
function highlight(text, kw){
  if(!kw||!text) return escHtml(text||'');
  const esc = escHtml(text);
  const re = kw.replace(/[.*+?^\${}()|[\\\\]\\\\]/g,'\\\\$&').replace(/\\*/g,'\\\\S*');
  return esc.replace(new RegExp('('+re+')','gi'),'<span class="highlight">$1</span>');
}

// ── 高级折叠 ──
function toggleAdv(){
  const panel = document.getElementById('advPanel');
  const arrow = document.getElementById('advArrow');
  const open = panel.classList.toggle('open');
  arrow.classList.toggle('open', open);
}
function clearAdv(){
  document.getElementById('advGroup').value='';
  document.getElementById('advArtifact').value='';
  document.getElementById('advPkg').value='any';
}
function clearAll(){
  document.getElementById('mainInput').value='';
  clearAdv();
  searchResults=[];selectedIndex=-1;currentPage=0;
  document.getElementById('resultsList').innerHTML='<div class="empty-hint">输入关键词或展开高级搜索<br>连接 Maven 中央仓库检索依赖</div>';
  document.getElementById('resultCount').textContent='搜索结果';
  document.getElementById('pagination').style.display='none';
  document.getElementById('detailContent').innerHTML='<div class="detail-empty"><svg width="40" height="40" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg><div>点击左侧结果查看详情</div></div>';
  showStatus('就绪');
}

// ── 收集搜索参数 ──
function collectParams(page){
  return {
    keyword:    document.getElementById('mainInput').value.trim(),
    groupId:    document.getElementById('advGroup').value.trim(),
    artifactId: document.getElementById('advArtifact').value.trim(),
    packaging:  document.getElementById('advPkg').value,
    page:       page || 0,
    pageSize:   parseInt(document.getElementById('advPageSize').value) || 20
  };
}

// ── 执行搜索 ──
function doSearch(page){
  const params = collectParams(page || 0);
  if(!params.keyword && !params.groupId && !params.artifactId){
    showStatus('请至少输入一个搜索条件');
    return;
  }
  lastParams = params;
  currentPage = params.page;
  document.getElementById('searchBtn').disabled = true;
  showStatus('正在搜索...', true);
  vscode.postMessage({ command: 'search', params });
}

// ── 翻页 ──
function goPage(p){
  if(p < 0 || p >= totalPages) return;
  doSearch(p);
  document.getElementById('resultsList').scrollTop = 0;
}
function jumpPage(){
  const v = parseInt(document.getElementById('pageJump').value);
  if(isNaN(v)) return;
  goPage(v - 1);
  document.getElementById('pageJump').value = '';
}

// ── 快捷键 ──
document.getElementById('mainInput').addEventListener('input', e=>{
  clearTimeout(searchDebounce);
  if(e.target.value.trim().length >= 2){
    searchDebounce = setTimeout(()=>doSearch(0), 500);
  }
});
['mainInput','advGroup','advArtifact'].forEach(id=>{
  document.getElementById(id).addEventListener('keydown', e=>{
    if(e.key==='Enter'){ clearTimeout(searchDebounce); doSearch(0); }
  });
});
document.getElementById('mainInput').addEventListener('keydown', e=>{
  if(e.key==='ArrowDown'){ e.preventDefault(); selectItem(Math.min(selectedIndex+1, searchResults.length-1)); }
  if(e.key==='ArrowUp'){   e.preventDefault(); selectItem(Math.max(selectedIndex-1, 0)); }
});

// ── 渲染结果 ──
function renderResults(docs, params){
  const list = document.getElementById('resultsList');
  const countEl = document.getElementById('resultCount');
  if(!docs||docs.length===0){
    countEl.textContent = '无结果';
    list.innerHTML = '<div class="empty-hint">未找到匹配的依赖<br>请尝试其他关键词或通配符（如 spring*）</div>';
    document.getElementById('pagination').style.display = 'none';
    return;
  }

  const kw = params.keyword || params.artifactId || params.groupId;
  list.innerHTML = docs.map((item,i)=>\`
    <div class="result-item" data-index="\${i}" onclick="selectItem(\${i})">
      <div class="artifact-id">\${highlight(item.a, kw)}</div>
      <div class="group-id">\${highlight(item.g, kw)}</div>
      <div class="meta-row">
        \${item.latestVersion ? \`<span class="badge ver">v\${escHtml(item.latestVersion)}</span>\`:''}
        \${item.versionCount>1 ? \`<span class="badge cnt">\${item.versionCount} 版本</span>\`:''}
        \${item.p&&item.p!=='jar' ? \`<span class="badge pkg">\${escHtml(item.p)}</span>\`:''}
      </div>
    </div>\`).join('');

  if(docs.length > 0) selectItem(0);
}

// ── 渲染分页 ──
function renderPagination(numFound, pageSize, curPage){
  const total = Math.ceil(numFound / pageSize);
  totalPages = total;
  const pag = document.getElementById('pagination');
  const nums = document.getElementById('pageNums');

  if(total <= 1){ pag.style.display='none'; return; }
  pag.style.display='flex';

  document.getElementById('btnPrev').disabled = curPage === 0;
  document.getElementById('btnNext').disabled = curPage >= total - 1;

  // 页码按钮：显示 ≤7 个
  const pages = [];
  if(total <= 7){
    for(let i=0;i<total;i++) pages.push(i);
  } else {
    pages.push(0);
    let lo = Math.max(1, curPage-2), hi = Math.min(total-2, curPage+2);
    if(lo > 1) pages.push(-1); // ellipsis
    for(let i=lo;i<=hi;i++) pages.push(i);
    if(hi < total-2) pages.push(-2); // ellipsis
    pages.push(total-1);
  }

  nums.innerHTML = pages.map(p=>{
    if(p<0) return \`<span style="color:var(--desc);padding:3px 2px">…</span>\`;
    return \`<button class="page-btn\${p===curPage?' current':''}" onclick="goPage(\${p})">\${p+1}</button>\`;
  }).join('');
}

// ── 选中条目 ──
function selectItem(index){
  if(index<0||index>=searchResults.length) return;
  document.querySelectorAll('.result-item').forEach((el,i)=>el.classList.toggle('active',i===index));
  const el = document.querySelector('.result-item.active');
  if(el) el.scrollIntoView({block:'nearest',behavior:'smooth'});
  selectedIndex = index;
  showDetail(searchResults[index]);
}

// ── 详情 ──
function showDetail(item){
  const container = document.getElementById('detailContent');
  renderDetailWithVersions(container, item, item.latestVersion||'', [item.latestVersion||'']);
  vscode.postMessage({ command:'getVersions', groupId:item.g, artifactId:item.a });
  showStatus('正在加载版本列表...');
}

function renderDetailWithVersions(container, item, selVer, versions){
  const opts = versions.map(v=>\`<option value="\${escHtml(v)}"\${v===selVer?' selected':''}>\${escHtml(v)}</option>\`).join('');
  container.innerHTML = \`
    <div class="detail-section">
      <div class="detail-label">Artifact ID</div>
      <div class="detail-value large">\${escHtml(item.a)}</div>
    </div>
    <div class="detail-section">
      <div class="detail-label">Group ID</div>
      <div class="detail-value">\${escHtml(item.g)}</div>
    </div>
    <div class="detail-section">
      <div class="detail-label">版本选择 (\${versions.length} 个)</div>
      <select id="versionSelect" onchange="onVersionChange(this.value,\${JSON.stringify(item).replace(/"/g,'&quot;')})">
        \${opts}
      </select>
    </div>
    \${item.p?'<div class="detail-section"><div class="detail-label">Packaging</div><div class="detail-value">'+escHtml(item.p)+'</div></div>':''}
    <div class="divider"></div>
    <div class="detail-section">
      <div class="detail-label">Maven 坐标预览</div>
      <div class="xml-preview" id="xmlPreview">\${buildXml(item.g, item.a, selVer)}</div>
    </div>
    <div class="detail-section">
      <div class="action-bar">
        <button class="btn btn-insert" onclick="insertDep()">⬇ 插入到光标处</button>
        <button class="btn btn-secondary" onclick="copyXml()">📋 复制</button>
      </div>
    </div>\`;
}

function onVersionChange(ver, item){
  const el = document.getElementById('xmlPreview');
  if(el) el.innerHTML = buildXml(item.g, item.a, ver);
}

function buildXml(g,a,v){
  return \`<span class="xml-tag">&lt;dependency&gt;</span>
  <span class="xml-tag">&lt;groupId&gt;</span><span class="xml-value">\${escHtml(g)}</span><span class="xml-tag">&lt;/groupId&gt;</span>
  <span class="xml-tag">&lt;artifactId&gt;</span><span class="xml-value">\${escHtml(a)}</span><span class="xml-tag">&lt;/artifactId&gt;</span>
  <span class="xml-tag">&lt;version&gt;</span><span class="xml-value">\${escHtml(v)}</span><span class="xml-tag">&lt;/version&gt;</span>
<span class="xml-tag">&lt;/dependency&gt;</span>\`;
}

// ── 插入 / 复制 ──
function insertDep(){
  const item = searchResults[selectedIndex];
  const sel = document.getElementById('versionSelect');
  if(!item||!sel) return;
  vscode.postMessage({ command:'insert', groupId:item.g, artifactId:item.a, version:sel.value });
}
function copyXml(){
  const item = searchResults[selectedIndex];
  const sel = document.getElementById('versionSelect');
  if(!item||!sel) return;
  const xml = \`<dependency>\\n    <groupId>\${item.g}</groupId>\\n    <artifactId>\${item.a}</artifactId>\\n    <version>\${sel.value}</version>\\n</dependency>\`;
  vscode.postMessage({ command:'copyToClipboard', text:xml });
}

// ── 状态栏 ──
function showStatus(text, loading=false){
  const bar = document.getElementById('statusBar');
  const textEl = document.getElementById('statusText');
  textEl.textContent = text;
  const old = bar.querySelector('.spinner');
  if(old) old.remove();
  if(loading){
    const s=document.createElement('div'); s.className='spinner';
    bar.insertBefore(s, textEl);
  }
}

// ── 消息处理 ──
window.addEventListener('message', e=>{
  const msg = e.data;
  switch(msg.command){
    case 'searchResults':
      searchResults = msg.docs||[];
      numFound = msg.numFound||0;
      selectedIndex = -1;
      const ps = msg.params?.pageSize||20;
      const cp = msg.params?.page||0;
      document.getElementById('resultCount').textContent =
        numFound>0 ? \`共 \${numFound} 条，第 \${cp+1}/\${Math.ceil(numFound/ps)||1} 页\` : '无结果';
      renderResults(searchResults, msg.params||{});
      renderPagination(numFound, ps, cp);
      document.getElementById('searchBtn').disabled = false;
      showStatus(\`共找到 \${numFound} 条结果\`);
      break;

    case 'searchError':
      searchResults=[];
      document.getElementById('searchBtn').disabled = false;
      document.getElementById('pagination').style.display='none';
      showStatus('搜索失败');
      document.getElementById('resultsList').innerHTML=\`<div class="error-msg">\${escHtml(msg.message)}</div>\`;
      break;

    case 'versionsResult':
      if(selectedIndex>=0){
        const cur = searchResults[selectedIndex];
        if(cur&&cur.g===msg.groupId&&cur.a===msg.artifactId){
          const best = msg.versions[0]||cur.latestVersion||'';
          renderDetailWithVersions(
            document.getElementById('detailContent'),
            cur, best,
            msg.versions.length>0 ? msg.versions : [cur.latestVersion||'']
          );
        }
      }
      showStatus(\`已加载 \${msg.versions.length} 个版本\`);
      break;

    case 'versionsError':
      showStatus('版本加载失败');
      break;

    case 'insertSuccess':
      showStatus('✅ 依赖已插入到光标处');
      break;
  }
});

document.getElementById('mainInput').focus();
</script>
</body>
</html>`;
  }

  public dispose() {
    MavenSearchPanel.currentPanel = undefined;
    this._panel.dispose();
    while (this._disposables.length) {
      const x = this._disposables.pop();
      if (x) x.dispose();
    }
  }
}
