import { useState } from "react";
import { providerImageLimit, providerImageTypes, providerPositionLimit, type ProviderAttachment, type ProviderPosition } from "./agentProvider.ts";

type Props = {
  attachment: ProviderAttachment;
  onChange: (next: ProviderAttachment) => void;
  markedPosition?: ProviderPosition | null;
  disabled?: boolean;
};

const positionLabel = ({ x, y, z }: ProviderPosition) => `${x}, ${y}, ${z}`;

export function ProviderAttachments({ attachment, onChange, markedPosition, disabled }: Props) {
  const [feedback, setFeedback] = useState("");
  const positions = attachment.positions ?? [];
  const canMark = markedPosition && positions.length < providerPositionLimit &&
    !positions.some(({ x, y, z }) => x === markedPosition.x && y === markedPosition.y && z === markedPosition.z);
  return <div className="agent-attachments provider-attachments">
    <label>模型参考图<input type="file" aria-label="模型参考图" accept={providerImageTypes.join(",")} disabled={disabled} onChange={event => {
      const image = event.target.files?.[0];
      event.target.value = "";
      if (!image) return;
      if (!providerImageTypes.includes(image.type) || !image.size || image.size > providerImageLimit) {
        setFeedback("请选择不超过 2 MB 的 PNG、JPEG、WebP 或 GIF。");
        return;
      }
      setFeedback("");
      onChange({ ...attachment, image });
    }} /></label>
    {attachment.image && <button type="button" className="agent-chip" disabled={disabled} onClick={() => onChange({ ...attachment, image: undefined })}>
      移除参考图 {attachment.image instanceof File ? attachment.image.name : ""}
    </button>}
    <button type="button" disabled={disabled || !canMark} onClick={() => {
      if (markedPosition) onChange({ ...attachment, positions: [...positions, markedPosition] });
    }}>附上所选方块坐标</button>
    {positions.map((position, index) => <button key={positionLabel(position)} type="button" className="agent-chip" disabled={disabled}
      onClick={() => onChange({ ...attachment, positions: positions.filter((_, i) => i !== index) })}>移除标记 {positionLabel(position)}</button>)}
    {feedback && <p role="status">{feedback}</p>}
  </div>;
}
