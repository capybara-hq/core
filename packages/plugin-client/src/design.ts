import { type ComponentType, createElement, type ReactNode } from "react";
import type {
  BoardCard,
  BoardProps,
  CardGridProps,
  CardProps,
  CellTitleProps,
  DataTableProps,
  DisclosureProps,
  FilterChipProps,
  ItemListItemProps,
  ItemListProps,
  MarkdownProps,
  ObjectCardProps,
  StatusMarkProps,
  ViewBlocksProps,
} from "./design/display.js";
import { clientHost, type DesignName } from "./design/host.js";
import type {
  DangerConfirmProps,
  DialogProps,
  FieldProps,
  InputProps,
  PrincipalPickerProps,
  SegmentedProps,
  SheetProps,
  TextareaProps,
} from "./design/inputs-overlays.js";
import type {
  AvatarProps,
  AvatarStackProps,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  CopyCodeProps,
  CopyFieldProps,
  IconProps,
  KbdProps,
  KeyValueProps,
  LogoProps,
  MenuProps,
  PersonNameProps,
  PopoverProps,
  PropertySectionProps,
  RadioGroupProps,
  SelectProps,
  SpinnerProps,
  StackProps,
  SwitchProps,
  TextProps,
  TooltipProps,
} from "./design/primitives.js";
import type {
  ActionRowProps,
  DetailPageProps,
  EmptyStateProps,
  FormPageProps,
  FormSectionProps,
  ListPageProps,
  SettingsPageProps,
  TabsProps,
} from "./design/templates.js";
import type { UsageMeterProps } from "./usage-meter.js";

export type {
  BoardCard,
  BoardColumn,
  BoardProps,
  CardGridProps,
  CardProps,
  CellTitleProps,
  DataTableColumn,
  DataTableProps,
  DisclosureProps,
  FilterChipProps,
  ItemListItemProps,
  ItemListProps,
  ItemListRow,
  MarkdownProps,
  ObjectCardAction,
  ObjectCardProps,
  StatusMarkProps,
  ViewBlocksProps,
} from "./design/display.js";
export { clientHost, DESIGN_NAMES, setClientHost } from "./design/host.js";
export type {
  DangerConfirmProps,
  DialogProps,
  FieldProps,
  InputProps,
  PrincipalOption,
  PrincipalPickerProps,
  SegmentedProps,
  SheetProps,
  TextareaProps,
} from "./design/inputs-overlays.js";
export type {
  AvatarPresetId,
  AvatarProps,
  AvatarStackItem,
  AvatarStackProps,
  AvatarValue,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  CopyCodeProps,
  CopyFieldProps,
  IconProps,
  KbdProps,
  KeyValueProps,
  LogoProps,
  MenuItem,
  MenuProps,
  PersonNameProps,
  PopoverProps,
  PropertySectionProps,
  RadioGroupProps,
  SelectOption,
  SelectProps,
  SpinnerProps,
  StackProps,
  SwitchProps,
  TextProps,
  TooltipProps,
} from "./design/primitives.js";
export type {
  ActionRowProps,
  DetailPageProps,
  EmptyStateProps,
  FormPageProps,
  FormSectionProps,
  HeaderButtonIcon,
  ListMoreProps,
  ListPageProps,
  ListScope,
  LoadingBlockShape,
  PageAction,
  PageHeader,
  SettingsPageProps,
  TabsProps,
} from "./design/templates.js";
export type { UsageMeterProps } from "./usage-meter.js";

export interface LinkButtonProps {
  href: string;
  children: ReactNode;
}
export interface TextLinkProps {
  href: string;
  children: ReactNode;
}

function forward<P>(name: DesignName): ComponentType<P> {
  const Forwarded = (props: P) => {
    const design = clientHost()?.design;
    const Target =
      design && Object.hasOwn(design, name) ? (design[name] as ComponentType<P>) : undefined;
    if (!Target) {
      throw new Error(
        `The Capybara client host provides no design component "${name}"; ` +
          "this package only works inside the host or @capybara-hq/plugin-client/testing.",
      );
    }
    return createElement(Target as ComponentType<object>, props as object);
  };
  Forwarded.displayName = name;
  return Forwarded;
}

export const Button = forward<ButtonProps>("Button");
export const Badge = forward<BadgeProps>("Badge");
export const Icon = forward<IconProps>("Icon");
export const KeyValue = forward<KeyValueProps>("KeyValue");
export const Kbd = forward<KbdProps>("Kbd");
export const Logo = forward<LogoProps>("Logo");
export const Spinner = forward<SpinnerProps>("Spinner");
export const Stack = forward<StackProps>("Stack");
export const Checkbox = forward<CheckboxProps>("Checkbox");
export const CopyCode = forward<CopyCodeProps>("CopyCode");
export const CopyField = forward<CopyFieldProps>("CopyField");
export const RadioGroup = forward<RadioGroupProps>("RadioGroup");
export const UsageMeter = forward<UsageMeterProps>("UsageMeter");
export const Switch = forward<SwitchProps>("Switch");
export const Text = forward<TextProps>("Text");
export const Tooltip = forward<TooltipProps>("Tooltip");
export const PropertySection = forward<PropertySectionProps>("PropertySection");
export const Select = forward<SelectProps>("Select");
export const ActionRow = forward<ActionRowProps>("ActionRow");
export const Avatar = forward<AvatarProps>("Avatar");
export const AvatarStack = forward<AvatarStackProps>("AvatarStack");
export const Card = forward<CardProps>("Card");
export const CardGrid = forward<CardGridProps>("CardGrid");
export const Disclosure = forward<DisclosureProps>("Disclosure");
export const ObjectCard = forward<ObjectCardProps>("ObjectCard");
export const StatusMark = forward<StatusMarkProps>("StatusMark");
export const LinkButton = forward<LinkButtonProps>("LinkButton");
export const TextLink = forward<TextLinkProps>("TextLink");
export const Board = forward<BoardProps<never>>("Board") as <C extends BoardCard>(
  props: BoardProps<C>,
) => React.ReactElement | null;
export const CellTitle = forward<CellTitleProps>("CellTitle");
export const DangerConfirm = forward<DangerConfirmProps>("DangerConfirm");
export const DataTable = forward<DataTableProps<never>>("DataTable") as <T>(
  props: DataTableProps<T>,
) => React.ReactElement | null;
export const DetailPage = forward<DetailPageProps>("DetailPage");
export const Dialog = forward<DialogProps>("Dialog");
export const EmptyState = forward<EmptyStateProps>("EmptyState");
export const Field = forward<FieldProps>("Field");
export const FilterChip = forward<FilterChipProps>("FilterChip");
export const FormPage = forward<FormPageProps>("FormPage");
export const FormSection = forward<FormSectionProps>("FormSection");
export const Input = forward<InputProps>("Input");
export const ItemList = forward<ItemListProps>("ItemList");
export const ItemListItem = forward<ItemListItemProps>("ItemListItem");
export const ListPage = forward<ListPageProps>("ListPage");
export const Markdown = forward<MarkdownProps>("Markdown");
export const Menu = forward<MenuProps>("Menu");
export const PersonName = forward<PersonNameProps>("PersonName");
export const Popover = forward<PopoverProps>("Popover");
export const PrincipalPicker = forward<PrincipalPickerProps>("PrincipalPicker");
export const Segmented = forward<SegmentedProps>("Segmented");
export const SettingsPage = forward<SettingsPageProps>("SettingsPage");
export const Sheet = forward<SheetProps>("Sheet");
export const Tabs = forward<TabsProps>("Tabs");
export const Textarea = forward<TextareaProps>("Textarea");
/** The host's renderer of a `UiView`. */
export const ViewBlocks = forward<ViewBlocksProps>("ViewBlocks");
