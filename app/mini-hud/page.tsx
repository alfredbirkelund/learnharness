import type { Metadata } from "next";
import { MiniHudView } from "@/components/mini-hud";

export const metadata: Metadata = {
	title: "LearnHarness Mini-HUD",
};

export default function MiniHudPage() {
	return <MiniHudView />;
}
