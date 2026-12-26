import { Text } from "nsh";
import { Tooltip } from "nsh/base";
import type { JSX } from "nsh";

/**
 * 原生悬停提示（NSH `nsh/base` Tooltip，挂在元素 `tooltip` 属性上）：
 * - 由系统指针与键盘焦点驱动，不需要自己维护 hover 状态或绝对定位气泡；
 * - 指针划过工具栏时，在 300ms 连续窗口内自动跳过 delay 立即显示（GPUI 式工具条手感）；
 * - 自带 `Overlay` 置顶与屏幕安全区边缘翻转，不受父级 `overflow: hidden` 裁剪。
 */
export function HintTooltip(props: { text: string; placement?: "top" | "bottom" | "left" | "right" }): JSX.Element {
  return (
    <Tooltip
      placement={props.placement ?? "bottom"}
      offset={6}
      class="rounded-lg border border-border bg-popover px-2.5 py-1.5 shadow-lg transition-opacity duration-100"
      startingClass="opacity-0"
      endingClass="opacity-0"
    >
      <Text class="text-caption leading-4 text-popover-foreground">{props.text}</Text>
    </Tooltip>
  );
}
