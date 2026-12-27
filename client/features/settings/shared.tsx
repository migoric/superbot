import { Text, View, type JSX } from "nsh";
import { Button as BaseButton, Menu, MenuItem, Switch } from "nsh/base";
import { Icon, type IconName } from "../../ui/icon";
import { HintTooltip } from "../../ui/overlays/tooltip";
import { settingsTab, isCollabOwner } from "../state/store";

/** 下钻表单等独立卡（自带内边距与块间距） */
export const CARD = "gap-3 rounded-[10px] border border-border/70 bg-card p-4";

/** 行分组卡（无外内边距，行与行之间用 0.5px 分隔线） */
export const ROW_CARD = "overflow-hidden rounded-[10px] border border-border/70 bg-card";

/** 堆叠表单输入框（下钻编辑页使用） */
export const FIELD =
  "h-8 w-full rounded-[7px] border border-input/70 bg-card px-2.5 text-small text-foreground transition-colors duration-150 placeholder:text-faint focus:border-primary/50";

/** 设置行右侧单行输入框（高度 28px，与右侧小按钮等高对齐，宽度由外部指定） */
export const ROW_INPUT =
  "h-7 rounded-[6px] border border-input/80 bg-card px-2.5 text-small text-foreground transition-colors duration-150 placeholder:text-faint focus:border-primary/60";

export const ENGINES: { id: string; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "kimi", label: "Kimi" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "dsh", label: "DSH" },
];

export const ENGINE_FALLBACK: Array<{ id: string; label: string; kind: "cli" | "api" }> = [
  { id: "claude", label: "Claude Code", kind: "cli" },
  { id: "codex", label: "Codex", kind: "cli" },
  { id: "kimi", label: "Kimi Code", kind: "api" },
  { id: "deepseek", label: "DeepSeek", kind: "api" },
  { id: "dsh", label: "DeepSeek Harness", kind: "cli" },
];

/** 组外小标题 + 右侧轻量动作 + 白底分组卡（macOS Ventura+ 系统设置标准分组） */
export function GroupSection(props: {
  title: string;
  action?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
  cardTestID?: string;
  class?: string;
}) {
  return (
    <View class={`gap-1.5 ${props.class ?? ""}`} testID={props.testID}>
      <View class="h-[20px] flex-row items-center justify-between px-1">
        <Text class="text-caption font-semibold text-muted-foreground">{props.title}</Text>
        {props.action}
      </View>
      <View class={ROW_CARD} testID={props.cardTestID}>{props.children}</View>
    </View>
  );
}

/** 标签旁的 ⓘ 图标：平时浅灰细线，悬停/聚焦弹出原生 Tooltip（Overlay 置顶，不被分组卡裁剪） */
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

/** 统一设置行解剖：左侧标签（+可选 ⓘ）与可选数据副标题 / 右侧控件组右对齐 */
export function SettingRow(props: {
  label: string;
  tip?: string;
  tipTestID?: string;
  sub?: string;
  titleSuffix?: JSX.Element;
  ctrl?: JSX.Element;
  divider?: boolean;
  testID?: string;
  class?: string;
}) {
  return (
    <View
      testID={props.testID}
      class={`min-h-[38px] flex-row items-center justify-between gap-3 px-3.5 py-2 ${props.divider === false ? "" : "border-t border-border/40"} ${props.class ?? ""}`}
    >
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-1">
          <Text class="text-small text-foreground">{props.label}</Text>
          {props.tip ? <InfoHint text={props.tip} testID={props.tipTestID ?? `setting-tip-${props.label}`} /> : null}
          {props.titleSuffix}
        </View>
        {props.sub ? <Text class="truncate text-caption text-muted-foreground">{props.sub}</Text> : null}
      </View>
      {props.ctrl ? <View class="shrink-0 flex-row items-center gap-2">{props.ctrl}</View> : null}
    </View>
  );
}

/** 原生分段选择器（Segmented Control）：灰底轨道 + 白色滑块选中态，替代绿色芯片 */
export function Segmented(props: {
  items: Array<{ id: string; label: string; testID?: string; disabled?: boolean; icon?: JSX.Element }>;
  selected: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  return (
    <View class="flex-row items-center rounded-[7px] bg-[#e8e9e4] p-0.5">
      <Each of={props.items} key={(it) => it.id}>
        {(it) => {
          const itemDisabled = () => props.disabled === true || it().disabled === true;
          const on = () => props.selected === it().id;
          return (
            <BaseButton
              testID={it().testID ?? `seg-${it().id}`}
              disabled={itemDisabled()}
              onPress={() => { if (!itemDisabled()) props.onSelect(it().id); }}
              class={`h-6 shrink-0 flex-row items-center justify-center gap-1 rounded-[5px] px-2.5 transition-colors duration-100 ${
                on() ? "bg-card shadow-[0_1px_2px_rgba(0,0,0,0.11)]" : "hover:bg-white/50"
              }`}
            >
              {it().icon ?? null}
              <Text class={`text-small ${on() ? "font-semibold text-foreground" : "font-medium text-muted-foreground"} ${itemDisabled() ? "opacity-40" : ""}`}>
                {it().label}
              </Text>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );
}

/** 下拉弹出按钮（Pop-up Button）：白底细边 + 上下双箭头，菜单项支持自定义 testID 与选中勾 */
export function PopSelect(props: {
  testID?: string;
  label: string;
  selectedId?: string;
  items: Array<{ id: string; label: string; testID?: string; disabled?: boolean }>;
  onSelect: (id: string) => void;
  minWidth?: number;
  disabled?: boolean;
  tooltip?: string;
}) {
  return (
    <Menu
      presentation="auto"
      placement="bottom"
      align="end"
      offset={4}
      popupClass="min-w-[180px] rounded-[10px] border border-border/70 bg-popover p-1 shadow-xl"
      popupMacos={{ backdrop: { material: "menu", blending: "behindWindow", state: "active" } }}
      trigger={
        <BaseButton
          testID={props.testID}
          disabled={props.disabled}
          tooltip={props.tooltip ? <HintTooltip text={props.tooltip} placement="top" /> : undefined}
          class="h-[26px] min-w-[130px] max-w-[270px] shrink-0 flex-row items-center justify-between gap-3 rounded-[6px] border border-input/85 bg-card px-2.5 shadow-[0_0.5px_1px_rgba(0,0,0,0.04)] hover:bg-secondary/40"
        >
          <Text class="truncate text-small text-foreground">{props.label}</Text>
          <Icon name="chevrons-up-down" class="size-3 shrink-0 tint-muted-foreground" />
        </BaseButton>
      }
    >
      <Each of={props.items} key={(it) => it.id}>
        {(it) => {
          return (
            <MenuItem
              testID={it().testID ?? `pop-item-${it().id}`}
              disabled={it().disabled}
              onSelect={() => { if (!it().disabled) props.onSelect(it().id); }}
              class="h-8 flex-row items-center justify-between gap-4 rounded-md px-2.5 text-small text-foreground transition-colors hover:bg-accent focus:bg-accent"
            >
              <Text class="truncate text-small text-foreground">{it().label}</Text>
              {props.selectedId !== undefined && props.selectedId === it().id ? (
                <Icon name="check" class="size-3.5 tint-primary" />
              ) : null}
            </MenuItem>
          );
        }}
      </Each>
    </Menu>
  );
}

/** 原生尺寸小号开关：品牌绿只在这里与主按钮出现 */
export function SettingsSwitch(props: {
  testID?: string;
  accessibilityLabel?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <Switch
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      checked={props.checked}
      onChange={props.onChange}
      class="shrink-0"
      trackClass="h-[22px] w-[38px] flex-row items-center rounded-full bg-border px-[2px] transition-colors duration-150 checked:bg-primary"
      thumbClass="size-[18px] rounded-full bg-white transition-transform duration-150 checked:translate-x-[16px]"
      thumbStyle={{ boxShadow: "0 1px 3px rgba(0,0,0,0.22)" }}
    />
  );
}

export function NavItem(props: { id: "model" | "code" | "general" | "collab"; label: string; icon: IconName; tileClass?: string; iconTint?: string }) {
  const on = () => settingsTab() === props.id;
  return (
    <BaseButton
      testID={`settings-tab-${props.id}`}
      onPress={() => settingsTab.set(props.id === "code" && !isCollabOwner() ? "collab" : props.id)}
      class={`h-8 w-full flex-row items-center gap-2.5 rounded-[7px] px-2.5 transition-colors duration-150 ${
        on() ? "bg-sidebar-active shadow-[0_1px_2px_rgba(0,0,0,0.06)]" : "hover:bg-foreground/[0.04]"
      }`}
    >
      <View
        testID={`settings-tab-tile-${props.id}`}
        style={{ backgroundColor: "transparent" }}
        class="size-4 shrink-0 items-center justify-center"
      >
        <Icon name={props.icon} class={`size-4 ${on() ? "tint-primary" : "tint-muted-foreground"}`} />
      </View>
      <Text class={`text-small ${on() ? "font-semibold text-foreground" : "font-medium text-foreground/80"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

/** 兼容旧表单（MCP 编辑器等下钻表单内的少量标签切换） */
export function ChoiceChip(props: { testID: string; label: string; on: boolean; onPress: () => void }) {
  return (
    <BaseButton
      testID={props.testID}
      onPress={props.onPress}
      class={`h-7 shrink-0 flex-row items-center justify-center border px-2.5 transition-colors duration-150 ${
        props.on ? "border-primary/35 bg-primary/10" : "border-border/80 bg-card hover:bg-secondary/70"
      }`}
      style={{ borderRadius: 6 }}
    >
      <Text class={`text-caption font-medium ${props.on ? "text-primary" : "text-muted-foreground"}`}>
        {props.label}
      </Text>
    </BaseButton>
  );
}

/** 设置页专用紧凑按钮：26–28pt 高、6px 圆角；禁用态统一灰底灰字（绝不用绿底浅字） */
export function SettingsButton(props: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "xs" | "sm" | "md" | "lg";
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  icon?: IconName;
  iconClass?: string;
}) {
  const variant = () => props.variant ?? "primary";
  const disabled = () => props.disabled ?? false;
  const sizeCls = () => (props.size === "xs" ? "h-5 px-1.5" : props.size === "md" ? "h-8 px-3" : "h-7 px-2.5");
  const textSize = () => (props.size === "xs" ? "text-caption" : "text-small");
  const surface = () =>
    disabled() ? (variant() === "ghost" ? "bg-transparent" : "border border-border/60 bg-secondary")
    : variant() === "primary" ? "bg-primary hover:opacity-95"
    : variant() === "secondary" ? "border border-input/80 bg-card hover:bg-secondary/60"
    : variant() === "danger" ? "hover:bg-destructive/10"
    : "hover:bg-foreground/[0.05]";
  const textColor = () =>
    disabled() ? (variant() === "ghost" ? "text-faint" : "text-muted-foreground")
    : variant() === "primary" ? "text-primary-foreground"
    : variant() === "danger" ? "text-destructive"
    : variant() === "ghost" ? "text-primary" : "text-foreground";
  return (
    <BaseButton
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={() => { if (!disabled()) props.onPress(); }}
      class={`shrink-0 flex-row items-center justify-center gap-1 font-medium ${sizeCls()} ${surface()} ${props.class ?? ""}`}
      style={{ borderRadius: 6, opacity: 1 }}
    >
      {props.icon ? <Icon name={props.icon} class={`size-3.5 ${props.iconClass ?? ""}`} /> : null}
      <Text class={`${textSize()} font-medium ${textColor()}`}>{props.label}</Text>
    </BaseButton>
  );
}
