import { Text, View } from "nsh";
import { SHADOW_CARD } from "../../ui/atmosphere";
import { isCollabOwner } from "../state/store";
import { routerConfig } from "../state/router-config";
import { RouterModelCard } from "./code-tab";

function MemberModelCard() {
  const cfg = () => routerConfig();
  return (
    <View testID="model-member-readonly" class="gap-3 rounded-[20px] border border-border/60 bg-card p-5" style={{ boxShadow: SHADOW_CARD }}>
      <Text class="text-body font-semibold text-foreground">当前主模型（只读）</Text>
      <If when={cfg()} else={<Text class="text-small text-muted-foreground">正在读取模型配置…</Text>}>
        <View class="gap-1.5 rounded-xl bg-secondary/40 p-3.5">
          <Text class="text-small text-foreground">模型：{cfg()?.model || "未配置"}</Text>
          <Text class="text-caption text-muted-foreground">接口地址：{cfg()?.baseUrl || "默认"}</Text>
          <Text class="text-caption text-faint">密钥：{cfg()?.preview ?? "未配置"}（{cfg()?.sourceLabel ?? "本机配置"}）</Text>
        </View>
      </If>
      <Text class="text-caption leading-relaxed text-muted-foreground">
        主模型接口与 API 密钥仅空间负责人可修改，密钥不会下发给成员。如需更换模型或排查连接问题，请联系负责人。
      </Text>
    </View>
  );
}

/** 「模型」独立页签：所有角色都能看懂当前大脑；负责人可改，成员只读不撞墙 */
export function ModelTab() {
  return (
    <View class="gap-4 px-6 py-5">
      <If when={isCollabOwner()} else={<MemberModelCard />}>
        <RouterModelCard />
      </If>
    </View>
  );
}
