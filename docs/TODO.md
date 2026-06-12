# 待办事项（TODO.md）

> 定期清理：已完成项移入下方"已完成"区，过期项直接删除。

## 进行中

- [ ] **等待用户对 alpha.1 做视觉终审**（`npm run dev` 体验；自动化验收 11/12 项已过）
- [ ] 用户决定分支去向：合并 `feat/0.1.0-alpha.1` → main，或继续在分支上做 alpha.2

## alpha.1 遗留（小项，不阻塞）

- [ ] 验收 #8「切后台暂停」需真机手动复核（visibilitychange 逻辑已实现并有 dt 钳制护栏）
- [ ] 页面加载后 200ms 内点击释放会静默走 1.2s 降级（prewarm 未完成）——alpha.2 给按钮加就绪态
- [ ] reduced-motion 下镜像淡出用的 --ease-in-soft 变量在镜像 fixed 元素上的继承确认（目前带 ease-in 回退，工作正常）
- [ ] Windows 经典滚动条折行一致性已间接验证，真机矩阵验收在 rc.1

## alpha.2 范围（见技术路线 §15）

- [ ] 长按蓄力交互（charging 状态完整实现 + 快速路径 0.8s 预备）
- [ ] 极光 CSS 光斑背景层 + AuroraController 四态
- [ ] 毛玻璃/赛璐璐完整风格落地（GlassPanel、贴纸感按钮、高光形状）
- [ ] 高端档辉光 pass（--fx-glow）
- [ ] 风场网格缓冲复用（每帧 ~19KB GC，T5 审查 advisory）
- [ ] 余韵阶段微交互（萤火上浮、安慰语逐字淡入、aurora swell）

## 未开始（实现阶段）

- [ ] 项目脚手架搭建（Next.js 16 静态导出）
- [ ] 粒子特效引擎核心模块
- [ ] UI 组件与页面
- [ ] i18n 七语言文案
- [ ] Cloudflare Workers static assets 部署配置（Pages 亦可，见技术路线 §11）

## 已完成

- [x] 2026-06-12 git 初始化，提交 CLAUDE.md
- [x] 2026-06-12 docs/ 持久化记忆骨架
- [x] 2026-06-12 四方向并行调研（特效/风格/技术栈/交互）+ 缺口批判
- [x] 2026-06-12 核心风格约束文档（docs/plan/2026-06-12-style-constraints.md）
- [x] 2026-06-12 技术路线文档（docs/plan/2026-06-12-tech-route.md，含 19 条冲突裁决）
- [x] 2026-06-12 对抗性自审（29 agent，18 个真问题全部修复）
- [x] 2026-06-12 **用户审阅通过**：框架改为 Next.js 静态导出（SEO），其余裁决维持
- [x] 2026-06-12 CLAUDE.md 同步更新（Next.js 静态导出 + Workers 部署表述）
