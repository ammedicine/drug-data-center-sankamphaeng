import Image from "next/image";

/** Decorative mark alongside the existing accessible application name. */
export function BrandMark({ size }: { size: number }) {
  return (
    <Image
      src="/branding/sdc-agent-mark.png"
      alt=""
      width={size}
      height={size}
      unoptimized
      className="shrink-0 object-contain"
    />
  );
}
