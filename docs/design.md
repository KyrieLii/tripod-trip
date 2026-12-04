# Tripod Trip 游记工作台 · 首版设计

## 使用场景与范围

一位作者将一趟旅程整理成有章节的摄影游记。读者通过链接在手机或桌面阅读，无需登录。首版以本机编辑、静态发布为默认模式，可在自己的托管空间发布。暂缓多人协作、公众号和小红书授权与分篇。

## 两张核心页面

### 作者工作台

桌面顶栏包含品牌、保存状态、预览、发布。左栏包含游记切换、新建、当前游记的章节目录与添加章节。中央画布从标题进入单栏 Milkdown 即时排版正文，封面、地点、日期与引言可展开设置。支持在段落之间插图、批量选择或直接粘贴、调整图片位置。窄屏把左栏收进目录按钮。正文使用 Markdown 保存，二级标题生成章节目录，可切换源码。

### 读者展示册

整幅横向摄影封面，居中的标题与简短引言，接按顺序排版的章节、段落、大图与图注。目录可跳转，图片点开可看大图。优先适配单手滑动的手机。页面基础内容用静态 HTML 输出，首图优先加载，正文使用带固有宽高的响应式图片、异步解码和原生懒加载。颜色以淡绿色侧栏、深绿控件与深灰正文为主，中文标题用系统宋体，工具栏用系统无衬线体。字体、图标和照片均不依赖境外运行时请求。

## 数据与发布边界

草稿是有稳定 ID 的游记，编辑器沿用 knotes 的 Milkdown 技术栈，将整篇游记保存为 Markdown 字符串，附带本地图片的尺寸和小图路径。旧版章节草稿在读取时转换，编辑保存后写入新格式。图片字节单独存储。阅读页以 markdown-it 渲染正文，禁用原始 HTML。作者编辑中自动保存，并显示保存中、已保存、失败状态。发布必须先保存当前版本；发布复制静态阅读页和它引用的图片，随后的草稿编辑不会改变已发布版本。新游记第一次发布后获得稳定地址，再次发布沿用该地址。发布目录可独立部署至静态托管。显示本地预览地址与部署目录，避免把本机地址当成公网分享地址。

## 并行实现契约

- 编辑工作台负责 public/index.html、public/editor.js、public/editor.css，自己处理空状态、移动端、自动保存与批量图片导入。
- 草稿与媒体服务负责 server.ts、public/sample.json、本地文件和 API。Node 22.18+，原生 HTTP，默认监听 127.0.0.1，写接口拒绝跨源，静态服务限制开放目录。
- 阅读与发布模块负责 publish.ts、reader/。发布产物仅依赖相对路径，可在任意静态托管的子目录打开。服务导入 renderJournal 和 publishJournal 两个函数。
- 主任务负责集成、使用说明、跨模块验证。验证路径包含粘贴、批量百图、刷新恢复、发布后继续编辑、移动阅读。

### 统一数据形状

Journal = {id, title, place, date, intro, cover: Photo|null, markdown: string, photos: Photo[]}。旧草稿支持 chapters: [{id,title,blocks: Block[]}]。
Photo = {src,small,width,height,caption}；src/small 为同源的 /photos/ 或 /media/ 路径。small 为空字符串时回退 src。
Block = {type:"text",text} 或 {type:"photo",photo:Photo}。章节、内容块按数组顺序输出。
GET /api/journals → [{id,title}]，POST /api/journals → 新 Journal，GET/PUT /api/journals/:id → Journal。
POST /api/media → {src}，单次请求体是一张编码后的 WebP/JPEG/PNG 图片。编辑器逐张缩放至长边 2000 和 800 像素，分别上传，保存实际大图宽高。
GET /api/journals/:id/preview → 读取已保存草稿的 HTML；POST /api/journals/:id/publish → {url:"/published/<id>/",directory:"published/<id>"}。
renderJournal(journal) → 预览 HTML；publishJournal(journal,{publicDir,mediaDir,publishDir}) → Promise<void>，publishDir 是所有已发布游记的根目录。

## 成本与上线

以同一份静态产物在国内分别测首屏与图片吞吐。小流量先试同站托管，减少域名与部署环节；需要独立图床再切对象存储。长期面向大陆使用 EdgeOne Pages 大陆加速要准备已备案域名。七牛标准存储与回源有免费额度，HTTPS CDN 下行需单独核算。
