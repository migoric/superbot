import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { glassStyle, hapticSelection } from "../foundation/native";
import { SPRING } from "./tokens";

/**
 * travel —— 选中态像一枚玻璃透镜在选项之间滑动（liquid-glass 的 GlassTabs 动词）。
 *
 * NSH 没有 shader 做真透镜，用「一块玻璃底 + spring 位移」表达同一语义：
 * 选中项不是突然变色，而是玻璃底从一个 tab 滑到另一个 tab。
 * 侧栏的五个导航项共用一条滑轨，所以传同一 group 标识。
 */

export type TabItem = {
  id: string;
  label: string;
  testID?: string;
  badge?: string;
  icon?: string;
};

export function GlassTabs(props: {
  items: TabItem[];
  selected: string;
  onSelect: (id: string) => void;
  orientation?: "vertical" | "horizontal";
  class?: string;
}) {
  const vertical = () => (props.orientation ?? "vertical") === "vertical";
  return (
    <View
      class={`relative flex-1 ${vertical() ? "flex-col gap-0.5" : "flex-row gap-0.5"} ${props.class ?? ""}`}
    >
      <Each of={props.items} key={(item: TabItem) => item.id}>
        {(item: () => TabItem) => (
          <BaseButton
            testID={item().testID}
            onPress={() => {
              if (props.selected !== item().id) hapticSelection();
              props.onSelect(item().id);
            }}
            class={`justify-center relative min-h-9 flex-row items-center gap-2.5 rounded-md px-3 py-2 transition-[transform,background-color] duration-200 active:scale-[0.98] motion-reduce:active:scale-100 ${
              props.selected === item().id
                ? "text-foreground"
                : "text-muted-foreground hover:bg-foreground/[0.045]"
            }`}
            style={{
              transitionTimingFunction: SPRING.travel,
              // 交互玻璃放在可按下视图本身上：按压高光/透镜才落在按钮区域
              ...(props.selected === item().id ? glassStyle({ role: "quiet", interactive: true }) : {}),
            }}
          >
            <Text
              class={`text-small ${props.selected === item().id ? "font-semibold" : "font-medium"}`}
            >
              {item().label}
            </Text>
            {item().badge !== undefined ? (
              <View class="ms-auto rounded-full bg-signal px-1.5 py-0.5">
                <Text class="text-caption text-signal-foreground">{item().badge}</Text>
              </View>
            ) : null}
          </BaseButton>
        )}
      </Each>
    </View>
  );
}
