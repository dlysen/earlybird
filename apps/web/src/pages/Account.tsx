// Any connected wallet: the user's own EarlyBird account (approve USDT, risk per trade, gas credit,
// auto-trading, claim) and this device's appearance. Admin settings live under Settings (cold wallet only).
import { AccentPicker, ModeSwitch } from '../components/ThemeControls';
import { Card, Section } from '../components/ui';
import { MyAccount, WalletGate } from '../wallet/WalletUi';

export function Account() {
  return (
    <>
      <Section className="pt-4">
        <WalletGate title="Connect your wallet" why="Connect the wallet you trade with to approve USDT, set your risk per trade and add gas credit. The bot then trades for you; you never sign a trade.">
          <MyAccount />
        </WalletGate>
      </Section>
      <Section className="grid gap-4 pt-6 pb-8 lg:grid-cols-2">
        <Card title="Appearance" subtitle="Saved on this device.">
          <div className="space-y-4">
            <ModeSwitch />
            <div>
              <p className="eyebrow mb-2.5">Colour</p>
              <AccentPicker size="size-9" />
            </div>
          </div>
        </Card>
      </Section>
    </>
  );
}
