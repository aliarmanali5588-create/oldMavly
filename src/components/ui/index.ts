/**
 * Mavly UI kit — single source for every control.
 *
 * Nothing outside this directory may render a raw `<button>` with styling
 * classes; use these components (or compose them) instead.
 */
export { Button, buttonVariants, type ButtonProps } from "./button";
export { IconButton, SendButton, type IconButtonProps } from "./icon-button";
export { Chip, type ChipProps } from "./chip";
export { Segmented, type SegmentedProps, type SegmentedOption } from "./segmented";
export { SidebarItem, type SidebarItemProps } from "./sidebar-item";
export { PromptBox, type PromptBoxProps } from "./prompt-box";
export { Icon, iconClasses, type IconProps, type IconSize } from "./icon";
export { Input } from "./input";
export { Textarea } from "./textarea";
export { Switch } from "./switch";
export { Badge, badgeVariants } from "./badge";
export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
} from "./card";
export { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from "./tooltip";
