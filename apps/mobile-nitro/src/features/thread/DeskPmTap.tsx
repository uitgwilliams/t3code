import { MenuOverlay } from "../../ui/MenuButton.tsx";

const NOOP_SELECT = () => {};

/** An invisible native button over its parent: the tap, and what a screen reader says for it. */
export function DeskPmTap(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <MenuOverlay
      items={[]}
      onSelect={NOOP_SELECT}
      accessibilityTitle={props.label}
      onPress={props.onPress}
    />
  );
}
