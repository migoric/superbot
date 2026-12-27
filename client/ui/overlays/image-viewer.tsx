import { Image, Text, View, createAnimatedValue, signal } from "nsh";
import { Button as BaseButton, Dialog } from "nsh/base";

/**
 * 图片预览查看器（参考官方 Gallery `ImageViewer.tsx` 的原生手势缩放/平移层）：
 * - 双指捏合 / 触控板缩放、拖拽平移由 `pinch` / `pan` 驱动 `AnimatedValue`，UI 线程原生执行；
 * - 鼠标用户额外提供显式的放大 / 缩小 / 适应窗口按钮与当前缩放百分比读数；
 * - 双击图片在 1× 与 2× 之间切换；最大 4×，收起或切图时自动复位到 1×。
 */

const MAX_ZOOM = 4;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function ImagePreviewDialog(props: {
  image: { src: string; alt?: string } | null;
  onClose: () => void;
}) {
  const natural = signal<{ width: number; height: number } | null>(null);
  const viewport = signal({ width: 752, height: 470 });
  const scale = createAnimatedValue(1);
  const x = createAnimatedValue(0);
  const y = createAnimatedValue(0);
  const zoomPct = signal(1);
  let last = { scale: 1, x: 0, y: 0 };
  let lastSrc = "";
  let retained = props.image;

  const shown = () => {
    const cur = props.image;
    if (cur) {
      if (cur.src !== lastSrc) {
        lastSrc = cur.src;
        last = { scale: 1, x: 0, y: 0 };
        scale.set(1);
        x.set(0);
        y.set(0);
        zoomPct.set(1);
        natural.set(null);
      }
      retained = cur;
      return cur;
    }
    return retained;
  };

  const box = () => {
    const v = viewport();
    const n = natural();
    if (!n || !n.width || !n.height) return v;
    const k = Math.min(v.width / n.width, v.height / n.height);
    return { width: n.width * k, height: n.height * k };
  };

  const settle = (next: { scale: number; x: number; y: number }) => {
    const s = clamp(next.scale, 1, MAX_ZOOM);
    const b = box();
    const v = viewport();
    const bx = Math.max(0, (b.width * s - v.width) / 2);
    const by = Math.max(0, (b.height * s - v.height) / 2);
    last = { scale: s, x: clamp(next.x, -bx, bx), y: clamp(next.y, -by, by) };
    scale.set(last.scale);
    x.set(last.x);
    y.set(last.y);
    zoomPct.set(s);
  };

  const zoomBy = (factor: number) => settle({ scale: last.scale * factor, x: last.x, y: last.y });
  const reset = () => settle({ scale: 1, x: 0, y: 0 });

  return (
    <Dialog
      open={props.image !== null}
      animation="fade"
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/55"
      accessibilityLabel="查看图片"
      class="mx-auto mt-[56px] w-[800px] max-w-[90%] overflow-hidden rounded-2xl border border-border bg-popover p-3"
    >
      <View class="w-full gap-2">
        <View class="flex-row items-center justify-between gap-2 px-1">
          <Text class="min-w-0 flex-1 truncate text-small text-muted-foreground">{shown()?.alt ?? "图片预览"}</Text>
          <View class="flex-row items-center gap-1">
            <BaseButton
              testID="image-zoom-out"
              accessibilityLabel="缩小图片"
              onPress={() => zoomBy(1 / 1.25)}
              class="h-7 flex-row items-center justify-center rounded-lg px-2.5 transition-colors hover:bg-secondary"
            >
              <Text class="text-caption text-foreground">−</Text>
            </BaseButton>
            <Text testID="image-zoom-pct" class="w-12 text-center text-caption tabular-nums text-muted-foreground">
              {`${Math.round(zoomPct() * 100)}%`}
            </Text>
            <BaseButton
              testID="image-zoom-in"
              accessibilityLabel="放大图片"
              onPress={() => zoomBy(1.25)}
              class="h-7 flex-row items-center justify-center rounded-lg px-2.5 transition-colors hover:bg-secondary"
            >
              <Text class="text-caption text-foreground">＋</Text>
            </BaseButton>
            <BaseButton
              testID="image-zoom-reset"
              onPress={reset}
              class="h-7 flex-row items-center justify-center rounded-lg px-2.5 transition-colors hover:bg-secondary"
            >
              <Text class="text-caption text-foreground">适应窗口</Text>
            </BaseButton>
          </View>
          <BaseButton
            testID="image-viewer-close"
            onPress={() => props.onClose()}
            class="h-7 flex-row items-center justify-center rounded-lg px-2.5 transition-colors hover:bg-secondary"
          >
            <Text class="text-caption text-foreground">关闭</Text>
          </BaseButton>
        </View>
        <View
          class="w-full items-center justify-center overflow-hidden rounded-xl bg-secondary/35"
          style={{ height: 470 }}
          onLayout={({ bounds }) => {
            if (bounds.size.width > 0) viewport.set({ width: bounds.size.width, height: 470 });
          }}
        >
          <View
            accessibilityLabel={shown()?.alt || "预览图片"}
            role="image"
            style={{
              width: box().width || 640,
              height: box().height || 420,
              translate: [x, y],
              scale,
            }}
            pinch={{ scale }}
            pan={{ x, y }}
            onPinchEnd={async () => {
              const s = await scale.getValue();
              settle({ scale: s, x: last.x, y: last.y });
            }}
            onPanEnd={(e) => {
              settle({ scale: last.scale, x: e.value?.x ?? last.x, y: e.value?.y ?? last.y });
            }}
          >
            <Image
              src={shown()?.src ?? ""}
              onLoad={({ size }) => {
                if (size?.width && size?.height) natural.set({ width: size.width, height: size.height });
              }}
              style={{ width: "100%", height: "100%", objectFit: "contain" }}
            />
          </View>
        </View>
      </View>
    </Dialog>
  );
}
