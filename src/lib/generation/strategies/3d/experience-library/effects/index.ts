export const effectPresets = [
  { id: "studio-lighting", key: [4, 6, 4], intensity: 1.15, ambient: 0.55 },
  { id: "warm-hospitality", key: [3, 5, 2], intensity: 1.0, ambient: 0.7 },
  { id: "cool-saas", key: [-3, 4, 5], intensity: 0.9, ambient: 0.65 },
] as const;

export const materialPresets = ["matte", "brushed-metal", "frosted-glass", "ceramic", "concrete"] as const;
