import { createFileRoute } from "@tanstack/react-router";

import { PersonalSettingsPanel } from "../components/personal/PersonalSettingsPanel";

function SettingsPersonalRoute() {
  return <PersonalSettingsPanel />;
}

export const Route = createFileRoute("/_chat/settings/personal")({
  component: SettingsPersonalRoute,
});
