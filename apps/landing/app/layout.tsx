import type { ReactNode } from "react";
import "./globals.css";
import { GoogleTags } from "./google-tags";
export const metadata = {
  title: "Noscratch — 会話のそばで、仕事を進める。",
  description:
    "Slack・Chatwork・Gmail・X・Teamsの会話から、Macのターミナルへ。ワークスペースに合わせた作業と返信を、ひとつの流れに。nowlyのNoscratch。",
  metadataBase: new URL("https://noscratch.nowly.co.jp"),
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="ja">
      <head>
        <GoogleTags />
      </head>
      <body>{children}</body>
    </html>
  );
}
