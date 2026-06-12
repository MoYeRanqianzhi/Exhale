/**
 * 临时静态服务器 —— 仅用于本地验收（生产构建 out/ 的零网络请求审计）。
 * 不是部署产物：部署用 Cloudflare Workers static assets（技术路线 §11）。
 * 用法：node scripts/static-serve.mjs [port]（默认 3210）
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = path.join(process.cwd(), "out");
const port = Number(process.argv[2] || 3210);
/** 极简 MIME 表：覆盖静态导出产物会出现的扩展名即可 */
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

http
  .createServer((req, res) => {
    // 去掉查询串、解码路径；目录请求落到 index.html
    let p = decodeURIComponent((req.url || "/").split("?")[0]);
    if (p.endsWith("/")) p += "index.html";
    const f = path.join(root, p);
    // 防目录穿越：解析后必须仍在 root 内
    if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": mime[path.extname(f)] ?? "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  })
  .listen(port, () => console.log(`STATIC_READY on ${port}`));
