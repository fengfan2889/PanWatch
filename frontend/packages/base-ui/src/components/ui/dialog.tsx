import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { cn } from '../../cn'

const Dialog = DialogPrimitive.Root
const DialogTrigger = DialogPrimitive.Trigger
const DialogClose = DialogPrimitive.Close

const DialogPortal = DialogPrimitive.Portal

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      'fixed inset-0 z-50 bg-black/40 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

interface DialogDragOffset {
  x: number
  y: number
}

interface DialogDragState {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  baseLeft: number
  baseTop: number
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    /** 覆盖遮罩样式：并排布局下需要把遮罩变透明并放行点击，让右侧面板可交互。 */
    overlayClassName?: string
    /**
     * 仅点右上角叉号时触发。Esc / 点外部 / 切换入口都不会走这里，
     * 用于「叉号关闭弹窗时一并关掉并排的 K 线面板」这类联动。
     */
    onCloseClick?: () => void
    /** 是否允许拖动；默认开启，拖动热区为标题栏或弹窗顶部 64px。 */
    draggable?: boolean
  }
>(({
  className,
  overlayClassName,
  children,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onCloseClick,
  draggable = true,
  style,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  ...props
}, ref) => {
  const openerRef = React.useRef<HTMLElement | null>(null)
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const dragRef = React.useRef<DialogDragState | null>(null)
  const [dragOffset, setDragOffset] = React.useState<DialogDragOffset>({ x: 0, y: 0 })
  const [dragging, setDragging] = React.useState(false)

  const assignRef = React.useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    if (typeof ref === 'function') {
      ref(node)
      return
    }
    if (ref) ref.current = node
  }, [ref])

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    onPointerDown?.(event)
    if (!draggable || event.button !== 0 || event.defaultPrevented) return

    const target = event.target as HTMLElement
    if (target.closest('button, input, textarea, select, a, [role="button"], [data-no-dialog-drag]')) return

    const content = contentRef.current
    if (!content) return
    const rect = content.getBoundingClientRect()
    const isHandle = Boolean(target.closest('[data-dialog-drag-handle]'))
    const isTopStrip = event.clientY - rect.top <= 64
    if (!isHandle && !isTopStrip) return

    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: dragOffset.x,
      originY: dragOffset.y,
      baseLeft: rect.left - dragOffset.x,
      baseTop: rect.top - dragOffset.y,
    }
    content.setPointerCapture(event.pointerId)
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    onPointerMove?.(event)
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId || event.defaultPrevented) return

    const content = contentRef.current
    if (!content) return
    const margin = 8
    const maxLeft = window.innerWidth - content.offsetWidth - margin
    const maxTop = window.innerHeight - content.offsetHeight - margin
    const desiredLeft = Math.min(Math.max(drag.baseLeft + event.clientX - drag.startX, margin), Math.max(margin, maxLeft))
    const desiredTop = Math.min(Math.max(drag.baseTop + event.clientY - drag.startY, margin), Math.max(margin, maxTop))
    setDragOffset({ x: desiredLeft - drag.baseLeft, y: desiredTop - drag.baseTop })
  }

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (contentRef.current?.hasPointerCapture(event.pointerId)) {
      contentRef.current.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    setDragging(false)
  }

  return (
    <DialogPortal>
      <DialogOverlay className={overlayClassName} />
      <div
        className="pointer-events-none fixed inset-0 z-50"
        style={{ transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }}
      >
        <DialogPrimitive.Content
          ref={assignRef}
          className={cn(
            'pointer-events-auto fixed left-1/2 top-[max(1rem,env(safe-area-inset-top))] md:top-1/2 z-50 w-[calc(100vw-1rem)] max-w-lg -translate-x-1/2 md:-translate-y-1/2 bg-card rounded-2xl shadow-[0_16px_70px_rgba(0,0,0,0.15)] p-6 pr-4 max-h-[calc(100vh-2rem-env(safe-area-inset-top))] md:max-h-[calc(100vh-2rem)] overflow-y-auto overflow-x-hidden overscroll-contain scrollbar duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95',
            dragging && 'select-none',
            className
          )}
          style={style}
          {...props}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => {
            finishDrag(event)
            onPointerUp?.(event)
          }}
          onPointerCancel={(event) => {
            finishDrag(event)
            onPointerCancel?.(event)
          }}
          onOpenAutoFocus={event => {
            setDragOffset({ x: 0, y: 0 })
            dragRef.current = null
            setDragging(false)
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
            onOpenAutoFocus?.(event)
          }}
          onCloseAutoFocus={event => {
            onCloseAutoFocus?.(event)
            // Controlled dialogs often open without a Radix DialogTrigger. Restore
            // their actual opener while respecting explicit focus handoffs.
            if (!event.defaultPrevented && openerRef.current?.isConnected) {
              event.preventDefault()
              openerRef.current.focus()
            }
          }}
        >
          {children}
          <DialogPrimitive.Close
            className="absolute right-4 top-4 w-8 h-8 rounded-xl flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-all"
            onClick={onCloseClick}
          >
            <X className="h-4 w-4" />
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </div>
    </DialogPortal>
  )
})
DialogContent.displayName = DialogPrimitive.Content.displayName

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    data-dialog-drag-handle=""
    className={cn('mb-5 cursor-grab select-none active:cursor-grabbing', className)}
    {...props}
  />
)
DialogHeader.displayName = 'DialogHeader'

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn('text-[16px] font-semibold text-foreground', className)}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-[13px] text-muted-foreground mt-1.5', className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
}
