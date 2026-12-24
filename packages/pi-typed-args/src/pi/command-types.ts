import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
    ArgumentDefinitions,
    CoreRegisteredTypedCommand,
    FlatArgumentDefinitions,
    InferArguments,
    SerializableArgumentValues,
    TypedCommandFormSymbols,
    TypedCommandRefinement,
    TypedParseResult,
} from "../types.ts";

export type TypedCommandHandler<Definitions extends ArgumentDefinitions> = (
    args: InferArguments<Definitions>,
    ctx: ExtensionCommandContext,
) => Promise<void> | void;

type MergeArgumentDefinitions<
    Shared extends ArgumentDefinitions,
    Local extends ArgumentDefinitions,
> = Shared & Local;

export type TypedCommandFormTitle = string | ((ctx: ExtensionContext) => string);
export type TypedCommandFormPolicy = "manual" | "missing" | "invalid" | "always";
export type TypedCommandInlineHelp = "auto" | "hidden";

export type TypedCommandGhostTextContext = {
    readonly ctx: ExtensionContext;
    readonly commandName: string;
    readonly subcommand?: string;
};

export type TypedCommandGhostText =
    | string
    | ((context: TypedCommandGhostTextContext) => string | undefined);

export type TypedCommandConfig<Definitions extends ArgumentDefinitions> = {
    description: string;
    args: Definitions;
    refine?: TypedCommandRefinement<Definitions>;
    formTitle?: TypedCommandFormTitle;
    formSymbols?: TypedCommandFormSymbols;

    /** Decide when command submission opens the form. Defaults to `missing`. */
    formPolicy?: TypedCommandFormPolicy;

    formPresets?: boolean;
    inlineHelp?: TypedCommandInlineHelp;
    ghostText?: TypedCommandGhostText;
};

export type TypedSubcommandDefinition<
    Shared extends ArgumentDefinitions,
    Local extends ArgumentDefinitions,
> = {
    description: string;
    aliases?: readonly string[];
    args: Local;
    refine?: TypedCommandRefinement<MergeArgumentDefinitions<Shared, Local>>;
    formTitle?: TypedCommandFormTitle;
    formSymbols?: TypedCommandFormSymbols;
    formPolicy?: TypedCommandFormPolicy;
    formPresets?: boolean;
    inlineHelp?: TypedCommandInlineHelp;
    ghostText?: TypedCommandGhostText;
    run: TypedCommandHandler<MergeArgumentDefinitions<Shared, Local>>;
};

export type TypedSubcommandDefinitions<_TShared extends ArgumentDefinitions = ArgumentDefinitions> =
    Readonly<Record<string, ArgumentDefinitions>>;

type TypedSubcommandsFor<
    Shared extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Shared>,
> = {
    readonly [Name in keyof Subcommands]: TypedSubcommandDefinition<Shared, Subcommands[Name]>;
};

type SubcommandParseResult<
    Shared extends ArgumentDefinitions,
    Name extends PropertyKey,
    Local extends ArgumentDefinitions,
> =
    TypedParseResult<MergeArgumentDefinitions<Shared, Local>> extends infer Result
        ? Result extends object
            ? Result & { readonly subcommand: Name }
            : never
        : never;

export type TypedCommandParseResult<
    Shared extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Shared>,
> =
    | TypedParseResult<Shared>
    | {
          [Name in keyof Subcommands]: SubcommandParseResult<Shared, Name, Subcommands[Name]>;
      }[keyof Subcommands];

export type SerializableSubcommandInvocation<
    Shared extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Shared>,
> = {
    [Name in keyof Subcommands]: {
        readonly subcommand: Name;

        readonly args: SerializableArgumentValues<
            MergeArgumentDefinitions<Shared, Subcommands[Name]>
        >;
    };
}[keyof Subcommands];

export type TypedCommandDefinition<
    Definitions extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Definitions> =
        TypedSubcommandDefinitions<Definitions>,
> = TypedCommandConfig<Definitions> & {
    name: string;

    /** Root handler used when no subcommand token is present. */
    run?: TypedCommandHandler<Definitions>;

    subcommands?: TypedSubcommandsFor<Definitions, Subcommands>;
};

export type DefinedTypedCommand<
    Definitions extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Definitions> =
        TypedSubcommandDefinitions<Definitions>,
> = Readonly<TypedCommandDefinition<Definitions, Subcommands>> & {
    parse(rawArgs: string): TypedCommandParseResult<Definitions, Subcommands>;
    serialize(values: SerializableArgumentValues<Definitions>): string;

    serializeSubcommand(
        invocation: SerializableSubcommandInvocation<Definitions, Subcommands>,
    ): string;

    formatUsage(): string;
    formatHelp(): string;
};

export type InvocationTarget<Definitions extends ArgumentDefinitions> =
    | {
          kind: "extension";
          run: TypedCommandHandler<Definitions>;
      }
    | {
          kind: "skill";
          render(args: InferArguments<Definitions>, additionalInput?: string): string;
      };

export type RegisteredTypedCommand<Definitions extends ArgumentDefinitions = ArgumentDefinitions> =
    CoreRegisteredTypedCommand<Definitions> & {
        readonly formTitle?: TypedCommandFormTitle;
        readonly target?: InvocationTarget<FlatArgumentDefinitions>;
        readonly registrationId?: symbol;
        readonly ownerId?: symbol;
        readonly formSymbols: Required<TypedCommandFormSymbols>;
        readonly source?: "extension" | "skill";
        readonly formPolicy?: TypedCommandFormPolicy;
        readonly formPresets?: boolean;
        readonly inlineHelp?: TypedCommandInlineHelp;
        readonly ghostText?: TypedCommandGhostText;
        readonly aliases?: readonly string[];
        readonly subcommands?: Readonly<Record<string, RegisteredTypedCommand>>;
    };

export type PiTypedCommandLookup = {
    get(name: string): RegisteredTypedCommand | undefined;
    list(): readonly RegisteredTypedCommand[];
};

export type TypedCommandHandle<
    Definitions extends ArgumentDefinitions,
    Subcommands extends TypedSubcommandDefinitions<Definitions> =
        TypedSubcommandDefinitions<Definitions>,
> = {
    readonly definition: DefinedTypedCommand<Definitions, Subcommands>;
    readonly invocationName: string;
    parse(rawArgs: string): TypedCommandParseResult<Definitions, Subcommands>;
    serialize(values: SerializableArgumentValues<Definitions>): string;

    serializeSubcommand(
        invocation: SerializableSubcommandInvocation<Definitions, Subcommands>,
    ): string;

    formatUsage(): string;
    formatHelp(): string;

    /** Remove wrapper-owned metadata and listeners. Safe to call more than once. */
    dispose(): void;
};
