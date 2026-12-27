import { expect, test } from "nsh/test";
import { TextView } from "nsh/base";
import { normalizeDigestPrefixes } from "../features/board/content/markdown-body";

const DATE_SRC = "(?:\\d{4}[-./]\\d{1,2}[-./]\\d{1,2}|\\d{1,2}[/.]\\d{1,2}|\\d{1,2}月\\d{1,2}日)";
const EXT = [{ name: "digestMeta", pattern: `(${DATE_SRC})\\s*[｜|]\\s*([^\\s：:|｜*\\n][^：:|｜*\\n]{0,14}?)[：:]` }];

test("正文简报排版：列表行首日期分类粗体前缀剥壳后生成胶囊节点，不误伤普通粗体且纯文本纯净", () => {
  const src = [
    "引导句",
    "",
    "- **12/27｜开源模型**：蚂蚁百灵开源",
    "- **12/25｜近两日热瓜：**OpenAI 新模型",
    "- **2026-12-27 | 商业新方向**：Perplexity 动态",
    "- **12月27日｜好玩 Agent**：SGLang 语音智能体",
    "- **12.26｜开源模型**：补充格式日期",
    "- 普通 **重点保留** 加粗",
    "正文里 **12/27｜不算列表** 保持原样",
  ].join("\n");
  const norm = normalizeDigestPrefixes(src);
  expect(norm).toContain("- 12/27｜开源模型：蚂蚁百灵开源");
  expect(norm).toContain("- 12/25｜近两日热瓜：OpenAI 新模型");
  expect(norm).toContain("- 2026-12-27 | 商业新方向：Perplexity 动态");
  expect(norm).toContain("- 12月27日｜好玩 Agent：SGLang 语音智能体");
  expect(norm).toContain("- 12.26｜开源模型：补充格式日期");
  expect(norm).toContain("**重点保留**");
  expect(norm).toContain("**12/27｜不算列表**");

  const doc = TextView.parse(norm, { preserveLineBreaks: true, html: false }, EXT);
  const json = JSON.stringify(doc);
  expect((json.match(/"type":"custom"/g) || []).length).toBe(5);
  expect(json).toContain('"1":"12/27","2":"开源模型"');
  expect(json).toContain('"1":"2026-12-27","2":"商业新方向"');
  expect(json).toContain('"1":"12月27日","2":"好玩 Agent"');
  expect(TextView.plainText(doc)).toContain("12/27｜开源模型：蚂蚁百灵开源");
  expect(TextView.plainText(doc)).not.toContain("**12/27");
});
