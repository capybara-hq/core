import { AuthPage, Button, Field, Input, Segmented, Stack, Text } from "@capybara-hq/design";
import { useState } from "react";

type AuthDemoMode = "form" | "success" | "neutral" | "danger";

const MODES: readonly { value: AuthDemoMode; label: string }[] = [
  { value: "form", label: "登录" },
  { value: "success", label: "已连接" },
  { value: "neutral", label: "已拒绝" },
  { value: "danger", label: "已失效" },
];

/** T10 auth: sign-in form and centered outcome states (no shell). */
export function AuthTemplate() {
  const [mode, setMode] = useState<AuthDemoMode>("form");
  const [login, setLogin] = useState("grant");
  const [password, setPassword] = useState("");
  const switcher = (
    <Stack gap={12} align="center">
      {mode === "form" ? (
        <Text variant="small" tone="muted">
          忘记密码？请联系组织管理员。
        </Text>
      ) : null}
      <Segmented
        label="页面形态"
        value={mode}
        onChange={(v) => setMode(v as AuthDemoMode)}
        options={[...MODES]}
      />
    </Stack>
  );

  if (mode === "success") {
    return (
      <AuthPage
        title="已连接"
        subtitle="这台机器已连接，可以回到终端继续了。"
        result={{ tone: "success" }}
        footer={switcher}
      >
        <Button variant="primary" density="prominent">
          查看设备
        </Button>
      </AuthPage>
    );
  }
  if (mode === "neutral") {
    return (
      <AuthPage
        title="已拒绝"
        subtitle="这台机器不会连接。"
        result={{ tone: "neutral" }}
        footer={switcher}
      >
        <Button variant="primary" density="prominent">
          前往 Capybara
        </Button>
      </AuthPage>
    );
  }
  if (mode === "danger") {
    return (
      <AuthPage
        title="连接码已失效"
        subtitle="在机器上重新运行 capybara-device login，获取新的连接码。"
        result={{ tone: "danger" }}
        footer={switcher}
      >
        <Button density="prominent">前往 Capybara</Button>
      </AuthPage>
    );
  }
  return (
    <AuthPage title="登录" subtitle="示例组织" footer={switcher}>
      <Stack gap={16}>
        <Field label="账号">
          <Input value={login} autoComplete="username" onChange={(e) => setLogin(e.target.value)} />
        </Field>
        <Field label="密码">
          <Input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button variant="primary" density="prominent" shortcut="↵">
          登录
        </Button>
      </Stack>
    </AuthPage>
  );
}
