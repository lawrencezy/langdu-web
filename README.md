# 朗读 · 网页版

打开就能用的朗读器：把 AI 的回答、文章粘贴进来，马上读给你听。**声音在你的浏览器里合成，不联网、不上传文字**。

网址：https://lawrencezy.github.io/langdu-web/

- 第一次打开会下载离线声音（约 52 MB），存在浏览器里；以后打开不再下载，断网也能读。
- 点哪句从哪句读；拖动速度条，语速马上变（0.5–3 倍，不变调）；「去朗读页」翻回正在读的那句，「从本页读」从眼前这页读起。
- 也能选设备自带的声音。

声音是 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 的 WebAssembly 版 + Matcha 中英混读模型，许可见 `docs/LICENSES.md`。
