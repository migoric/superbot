import { View } from "nsh";
import { Icon } from "../icon";
import { HintTooltip } from "../overlays/tooltip";

/** 标签旁的 ⓘ 图标：平时浅灰细线，悬停弹出提示气泡，避免把解释句常驻在界面上 */
export function InfoHint(props: { text: string; testID?: string }) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={`说明：${props.text}`}
      tooltip={<HintTooltip text={props.text} placement="bottom" />}
      class="size-4 shrink-0 items-center justify-center rounded-full hover:bg-secondary"
    >
      <Icon name="info" class="size-3.5 tint-faint" />
    </View>
  );
}
