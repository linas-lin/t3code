import { createFileRoute } from "@tanstack/react-router";

import { PersonalTrackingPage } from "../components/personal/PersonalTrackingPage";

export const Route = createFileRoute("/_chat/personal")({
  component: PersonalTrackingPage,
});
