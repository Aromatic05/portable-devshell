# 文档站字体

站点从 `static/fonts/` 提供字体，构建时无需联网下载字体或安装字体工具。

- [HarmonyOS Sans SC](https://developer.huawei.com/consumer/cn/doc/design-guides/font-0000001828772001/) 用于正文和命令中的中文。随站提供 2021 年字体包中的原始 Regular TTF，优先使用本机已安装的同名字体。保留[原始许可协议](static/fonts/HarmonyOS-Sans-LICENSE.txt)及 `theme.toml` 中的页脚声明。请勿修改、裁剪、转换或单独分发该字体。
- [JetBrains Mono](https://github.com/google/fonts/tree/97b86ff6f36da243cc5de16185f9e82eebec2970/ofl/jetbrainsmono) 用于品牌、命令和代码，遵循 [SIL Open Font License 1.1](static/fonts/JetBrainsMono-OFL.txt)。使用 FontTools 4.69.1 和 Brotli 1.2.1 将上游的 `JetBrainsMono[wght].ttf` 转为 WOFF2，保留完整字符集和可变字重。

```sh
python -m fontTools.ttLib.woff2 compress 'JetBrainsMono[wght].ttf' -o jetbrains-mono.woff2
```
