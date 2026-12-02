import { HUD_STAT_KEYS, type PlayerHudStats } from '../logic';
import { HUD_STAT_LABELS, hudPercent } from '../utils/hud';

/** HUD の全項目（ハンド数＋HUD_STAT_KEYS）を、% と回数/機会数のタイルで並べる。showHands=false でハンド数を省く */
export function HudStatsGrid({ hud, showHands = true }: { hud: PlayerHudStats; showHands?: boolean }) {
  const items = [
    ...(showHands ? [{ label: 'ハンド数', value: hud.hands.toLocaleString(), sub: '' }] : []),
    ...HUD_STAT_KEYS.map(key => ({
      label: HUD_STAT_LABELS[key],
      value: hudPercent(hud[key]) === '-' ? '-' : `${hudPercent(hud[key])}%`,
      sub: `${hud[key].n}/${hud[key].d}`,
    })),
  ];
  return (
    <div className="grid grid-cols-4 gap-[1.2cqw]">
      {items.map(item => (
        <div
          key={item.label}
          className="bg-white rounded-[2cqw] border border-cream-200/90 px-[1cqw] py-[1.2cqw] flex flex-col items-center gap-[0.6cqw]"
        >
          <span className="text-[2.4cqw] text-cream-800 font-medium leading-none whitespace-nowrap">{item.label}</span>
          <span className="text-[3.4cqw] font-bold text-cream-900 tabular-nums leading-none">{item.value}</span>
          {item.sub && <span className="text-[2.4cqw] text-cream-800 tabular-nums leading-none">({item.sub})</span>}
        </div>
      ))}
    </div>
  );
}
