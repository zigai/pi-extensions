import type { ArgumentDefinitions, SerializableArgumentValues } from "../types.ts";
import type {
    DefinedTypedCommand,
    RegisteredTypedCommand,
    TypedCommandHandle,
    TypedSubcommandDefinitions,
} from "../pi/command-types.ts";

export function createCommandHandle<
    Definitions extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Definitions>,
>(
    definition: DefinedTypedCommand<Definitions, Subcommands>,
    command: RegisteredTypedCommand<Definitions>,
    invocationName: string,
    unregister: (command: RegisteredTypedCommand<Definitions>) => void,
): TypedCommandHandle<Definitions, Subcommands> {
    let disposed = false;

    return Object.freeze({
        definition,
        invocationName,
        parse(rawArgs: string) {
            return definition.parse(rawArgs);
        },
        serialize(values: SerializableArgumentValues<Definitions>) {
            return definition.serialize(values);
        },
        serializeSubcommand(invocation) {
            return definition.serializeSubcommand(invocation);
        },
        formatUsage() {
            return definition.formatUsage();
        },
        formatHelp() {
            return definition.formatHelp();
        },
        dispose() {
            if (disposed) {
                return;
            }

            disposed = true;
            unregister(command);
        },
    });
}
