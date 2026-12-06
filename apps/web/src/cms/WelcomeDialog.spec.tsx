import { useRef, useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WelcomeDialog } from './WelcomeDialog';

// The approved copy (#1119), word for word, so a rename or an edit in a copy file shows up here.
const STEP_1 = "Here you plan what to tell people about the person you've lost. Everything is saved as you go. You can stop and come back. Nothing is sent from this site. When a part is ready, you send it yourself from your phone.";
const STEP_2 = 'Start with The person: their name and dates. After that, open Announcement, Service, Obituary and Thank-yous when you are ready for each one. Each part is on the Overview and in the list on the left. On a phone, tap Sections at the top.';
const STEP_3 = "What you'll need is a checklist of real-world tasks, in the order they usually happen. Not everything applies to every family, and you don't need to do it all at once. Open it with the What you'll need button near the top of the page.";
const HINT = 'You can open this guide again from Your account.';

function Harness({ onClose = vi.fn(), withRef = true }: { onClose?: () => void; withRef?: boolean }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <div id="root">
      <button ref={opener} type="button" onClick={() => setOpen(true)}>
        Open guide
      </button>
      <WelcomeDialog
        open={open}
        returnFocusRef={withRef ? opener : undefined}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
      />
    </div>
  );
}

async function openGuide(onClose = vi.fn()) {
  const user = userEvent.setup();
  render(<Harness onClose={onClose} />);
  await user.click(screen.getByRole('button', { name: 'Open guide' }));
  return user;
}

const next = () => screen.getByRole('button', { name: 'Next' });

describe('WelcomeDialog', () => {
  afterEach(() => {
    cleanup();
    document.body.style.overflow = '';
  });

  it('renders nothing while closed', () => {
    render(<WelcomeDialog open={false} onClose={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens a labelled modal dialog on step 1 with the approved copy', async () => {
    await openGuide();
    const dialog = screen.getByRole('dialog', { name: 'How this site works' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: /^Step 1 of 3\s*What this site is for$/ })).toBeInTheDocument();
    expect(screen.getByText(STEP_1)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('keeps focus on the dialog title when it opens', async () => {
    await openGuide();
    expect(screen.getByRole('heading', { level: 2, name: 'How this site works' })).toHaveFocus();
  });

  it('puts focus on the dialog h2 right after open', async () => {
    await openGuide();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2, name: 'How this site works' }));
  });

  it('returns focus to the opener without returnFocusRef', async () => {
    const user = userEvent.setup();
    render(<Harness withRef={false} />);
    const opener = screen.getByRole('button', { name: 'Open guide' });
    opener.focus();
    await user.click(opener);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(opener).toHaveFocus();
  });

  it('the backdrop calls onClose', async () => {
    const onClose = vi.fn();
    await openGuide(onClose);
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Next moves to step 2 and focuses its heading; Back returns to step 1 the same way', async () => {
    const user = await openGuide();
    await user.click(next());
    const h2 = screen.getByRole('heading', { level: 3, name: /^Step 2 of 3\s*Five parts, one at a time$/ });
    expect(h2).toHaveFocus();
    expect(h2).toHaveAttribute('tabindex', '-1');
    expect(screen.getByText('Step 2 of 3')).toBeInTheDocument();
    expect(screen.getByText(STEP_2)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('heading', { level: 3, name: /^Step 1 of 3\s*What this site is for$/ })).toHaveFocus();
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
  });

  it('step 3 shows its copy and hint, and the forward button reads Got it', async () => {
    const user = await openGuide();
    await user.click(next());
    await user.click(next());
    expect(screen.getByRole('heading', { level: 3, name: /^Step 3 of 3\s*What you'll need$/ })).toHaveFocus();
    expect(screen.getByText('Step 3 of 3')).toBeInTheDocument();
    expect(screen.getByText(STEP_3)).toBeInTheDocument();
    expect(screen.getByText(HINT)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
  });

  it('Got it calls onClose and returns focus to the opener', async () => {
    const onClose = vi.fn();
    const user = await openGuide(onClose);
    await user.click(next());
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open guide' })).toHaveFocus();
  });

  it('Close calls onClose from any step', async () => {
    const onClose = vi.fn();
    const user = await openGuide(onClose);
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Open guide' })).toHaveFocus();
  });

  it('Escape calls onClose', async () => {
    const onClose = vi.fn();
    const user = await openGuide(onClose);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reopening starts at step 1', async () => {
    const user = await openGuide();
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Open guide' }));
    expect(screen.getByText('Step 1 of 3')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'How this site works' })).toHaveFocus();
  });

  it('uses no exclamation point and no order words between the four parts (C7, C10)', async () => {
    const user = await openGuide();
    const seen: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      seen.push(screen.getByRole('dialog').textContent ?? '');
      if (i < 2) {
        await user.click(next());
      }
    }
    const all = seen.join(' ');
    expect(all).not.toContain('!');
    expect(all).not.toMatch(/\b(first|then|finally|last)\b/i);
  });
});
