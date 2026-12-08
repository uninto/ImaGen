import { useEffect, useRef, useState, type PointerEvent } from 'react'
import type { Image } from './workstation.ts'

type Point = [number, number]

/** 换图时用 key 重新挂载。在图像上圈画标注：画布与图像原始尺寸一致、背景透明，导出为标注层 PNG（base64）；没有笔画时为 undefined。 */
export function MarkupCanvas({ image, onChange }: { image: Image; onChange: (markupB64: string | undefined) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [size, setSize] = useState<{ width: number; height: number }>()
  const [strokes, setStrokes] = useState<Point[][]>([])
  const drawing = useRef<Point[]>(undefined)
  const src = `data:image/${image.format};base64,${image.b64}`

  // 每次笔画变化时整张重画，并把结果交出去
  useEffect(() => {
    const canvas = canvasRef.current
    const context = canvas?.getContext('2d')
    if (!canvas || !context || !size) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.strokeStyle = '#e0241b'
    context.lineWidth = Math.max(4, Math.round(Math.max(size.width, size.height) / 150))
    context.lineCap = context.lineJoin = 'round'
    for (const stroke of strokes) {
      context.beginPath()
      stroke.forEach(([x, y], i) => (i ? context.lineTo(x, y) : context.moveTo(x, y)))
      if (stroke.length === 1) context.lineTo(stroke[0][0] + 0.1, stroke[0][1])
      context.stroke()
    }
    onChange(strokes.length ? canvas.toDataURL('image/png').split(',')[1] : undefined)
  }, [strokes, size])

  const point = (event: PointerEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect()
    return [((event.clientX - rect.left) / rect.width) * size!.width, ((event.clientY - rect.top) / rect.height) * size!.height]
  }

  return (
    <div className="markup">
      <div className="markup-stage">
        <img src={src} alt="要标注的源图像" onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} />
        {size && (
          <canvas
            ref={canvasRef}
            width={size.width}
            height={size.height}
            aria-label="标注画布：按住拖动圈出要修改的地方"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              drawing.current = [point(e)]
              setStrokes((s) => [...s, drawing.current!])
            }}
            onPointerMove={(e) => {
              if (!drawing.current) return
              drawing.current.push(point(e))
              setStrokes((s) => [...s.slice(0, -1), [...drawing.current!]])
            }}
            onPointerUp={() => (drawing.current = undefined)}
            onPointerCancel={() => (drawing.current = undefined)}
          />
        )}
      </div>
      <div className="row">
        <span className="note grow">按住拖动圈出要改的地方，在提示词里写明怎么改，并说明去掉标注痕迹。</span>
        <button type="button" className="link" disabled={!strokes.length} onClick={() => setStrokes((s) => s.slice(0, -1))}>撤销</button>
        <button type="button" className="link" disabled={!strokes.length} onClick={() => setStrokes([])}>清除</button>
      </div>
    </div>
  )
}
