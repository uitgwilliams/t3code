import { createFileRoute } from "@tanstack/react-router";
import { OperationsPage } from "../components/operations/OperationsPage";
import { readOperationsSearch } from "../components/operations/overview.logic";

export const Route = createFileRoute("/_chat/operations")({
  validateSearch: readOperationsSearch,
  component: OperationsPage,
});
