# 第三方组件和许可

- **sherpa-onnx** v2.0.4（`tts/sherpa-onnx-*`，WebAssembly 版，自己从源码编译）：Apache License 2.0，
  https://github.com/k2-fsa/sherpa-onnx 。里面带着 onnxruntime（MIT）等组件。
- **声音模型**（`voices/zhen/`）：sherpa-onnx 发布的 matcha-icefall-zh-en（中英混读，来自 ModelScope
  `dengcunqin/matcha_tts_zh_en_20251010`，用 icefall 的 baker_zh 配方改的代码训练）和 vocos-16khz-univ 声码器。
  这里存的是改小了的版本：声学模型的权重按半精度存，声码器的矩阵乘法压成 8 位整数（算法、声音不变）。
  训练数据的许可可能只允许非商业用途（标贝的中文数据就是这样）：本网站免费、不商用。拿去商用前请先查清楚。
- 网页本身（`index.html`、`*.js`、`*.css`、`tts/worker.js`）：lawrencezy。
