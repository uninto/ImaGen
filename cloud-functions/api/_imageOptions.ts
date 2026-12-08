// 生成接口与前端共用的取值：模型变体与可作为编辑源的图像格式。生成接口按此校验，前端按此提供选项。

export const MODELS = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'] as const
export type ModelVariant = (typeof MODELS)[number]

/** 可作为编辑源（图像或素材）的格式；SVG、GIF 不能编辑 */
export const EDITABLE_FORMATS: readonly string[] = ['png', 'webp', 'jpeg']
