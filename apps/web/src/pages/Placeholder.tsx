// Pages that get real data in a later build phase: show what they will hold and when.
import { useLocation } from 'react-router';
import { Card, EmptyState, Section } from '../components/ui';
import { NAV } from '../lib/nav';

export function Placeholder() {
  const { pathname } = useLocation();
  const item = NAV.find((n) => n.path === pathname);
  if (!item) return <NotFound />;
  const Icon = item.icon;
  return (
    <Section className="pt-4 pb-8">
      <Card>
        <EmptyState icon={<Icon />} title={`Arrives in Phase ${item.phase}`}>
          {item.blurb}
        </EmptyState>
      </Card>
    </Section>
  );
}

export function NotFound() {
  return (
    <Section className="pt-4">
      <Card>
        <EmptyState title="Page not found">That address doesn't match any page.</EmptyState>
      </Card>
    </Section>
  );
}
