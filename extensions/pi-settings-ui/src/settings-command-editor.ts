import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";

/** Intercepts Pi's reserved `/settings` submission while preserving the current editor component. */
export function createSettingsCommandEditor(
    base: EditorComponent,
    keybindings: Pick<KeybindingsManager, "matches">,
    openSettings: () => Promise<void>,
    reportOpenFailure: (cause: unknown) => void,
): EditorComponent {
    let opening = false;
    const handleInput = base.handleInput.bind(base);

    base.handleInput = (data) => {
        if (
            !opening &&
            keybindings.matches(data, "tui.input.submit") &&
            (base.getExpandedText?.() ?? base.getText()).trim() === "/settings"
        ) {
            opening = true;
            base.setText("");
            void openSettings().then(
                () => {
                    opening = false;
                },
                (cause: unknown) => {
                    opening = false;
                    reportOpenFailure(cause);
                },
            );

            return;
        }

        handleInput(data);
    };

    return base;
}
