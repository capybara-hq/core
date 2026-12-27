import { useState } from "react";
import { useDarkImage } from "../display/avatar";
import { Icon } from "../icons/icon";
import type { PickerItem, PickerProps } from "./composer";

/** Use the selected option, never a guess from the model name. */
export function selectedModel(groups: PickerProps["groups"]) {
  return groups.flatMap((group) => group.items).find((item) => item.checked);
}

export function ModelMark({ item, size = 20 }: { item: PickerItem | undefined; size?: 16 | 20 }) {
  const [failed, setFailed] = useState<string>();
  const image = item?.providerIcon;
  const dark = useDarkImage(image?.dark);
  const src = dark && image?.dark ? image.dark : image?.light;
  return src && src !== failed ? (
    <img
      className="cb-model-mark"
      src={src}
      alt=""
      width={size}
      height={size}
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
    />
  ) : (
    <Icon name={item?.icon ?? "cpu"} size={size} />
  );
}
