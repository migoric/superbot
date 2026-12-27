import { expect, test } from "nsh/test";
import { ROUTER_BOT } from "../features/core/protocol/task-model";

test("内置角色名称：统一入口为「中枢」，不再使用「小助」叠字昵称", () => {
  expect(ROUTER_BOT.name).toBe("中枢");
  expect(ROUTER_BOT.role).toBe("统一入口");
});
