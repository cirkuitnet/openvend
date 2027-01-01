import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import 'bulk/selection.dart';
import 'bulk/selection_bar.dart';
import 'core/data.dart';
import 'core/marketplaces.dart';
import 'core/push.dart';
import 'core/session.dart';
import 'router.dart';
import 'theme.dart';
import 'widgets/page.dart';
import 'widgets/poll.dart';
import 'widgets/states.dart';
import 'widgets/wordmark.dart';

typedef Destination = ({String path, String label, IconData icon, IconData selectedIcon});

const _selling = <Destination>[
  (path: '/home', label: 'Home', icon: Icons.home_outlined, selectedIcon: Icons.home),
  (path: '/items', label: 'Items', icon: Icons.sell_outlined, selectedIcon: Icons.sell),
  (path: '/review', label: 'Review', icon: Icons.rule_outlined, selectedIcon: Icons.rule),
  (path: '/alerts', label: 'Alerts', icon: Icons.notifications_outlined, selectedIcon: Icons.notifications),
];

/// What the phone's bar has room for. Alerts are on Home there.
const _bar = ['/home', '/items', _add, '/review'];
const _add = '/items/new';

List<Destination> _setup({required bool isAdmin, required bool dev, required bool phone}) => [
  (path: '/marketplaces', label: 'Marketplaces', icon: Icons.storefront_outlined, selectedIcon: Icons.storefront),
  (path: '/activity', label: 'Activity', icon: Icons.history, selectedIcon: Icons.history),
  if (phone || isAdmin)
    (
      path: '/notifications',
      label: 'Notifications',
      icon: Icons.phonelink_ring_outlined,
      selectedIcon: Icons.phonelink_ring,
    ),
  if (isAdmin) (path: '/ai', label: 'AI features', icon: Icons.auto_awesome_outlined, selectedIcon: Icons.auto_awesome),
  if (isAdmin) (path: '/workers', label: 'Workers', icon: Icons.dns_outlined, selectedIcon: Icons.dns),
  if (isAdmin) (path: '/users', label: 'Users', icon: Icons.group_outlined, selectedIcon: Icons.group),
  if (isAdmin && dev)
    (path: '/test-data', label: 'Test data', icon: Icons.science_outlined, selectedIcon: Icons.science),
];

/// Navigation around every signed-in screen: a sidebar on wide windows, a bar on phones.
/// Also keeps the counts fresh, and with them any list they summarize.
class AppShell extends ConsumerStatefulWidget {
  const AppShell({super.key, required this.location, required this.child});
  final String location;
  final Widget child;

  @override
  ConsumerState<AppShell> createState() => _AppShellState();
}

class _AppShellState extends ConsumerState<AppShell> {
  String get location => widget.location;
  Widget get child => widget.child;

  /// What the counts were when the lists were last loaded.
  String? _counts;
  bool _refreshed = false;

  @override
  Widget build(BuildContext context) {
    ref.listen(refreshedProvider, (_, _) => _refreshed = true);
    // Something changed on the server (a sale, an import): reload the lists too.
    ref.listen(statsProvider, (_, after) {
      if (after.isLoading || !after.hasValue) return;
      final counts = after.value?.toJson().toString();
      final known = _counts ??= counts;
      if (_refreshed) {
        // The lists were just loaded too, maybe a moment before these counts. So they still differ
        // from the known ones, and the next look reloads once more to be sure.
        _refreshed = false;
        return;
      }
      _counts = counts;
      if (counts != known) {
        ref
          ..invalidate(itemsProvider)
          ..invalidate(toFixProvider)
          ..invalidate(fixGroupsProvider)
          ..invalidate(itemProvider)
          ..invalidate(matchesProvider)
          ..invalidate(alertsProvider)
          ..invalidate(alertListProvider)
          ..invalidate(toHandOverProvider);
      }
    });

    // Keeps this phone's id fresh and opens what someone taps, whatever page is on.
    ref.listen(pushProvider, (_, _) {});
    ref.listen(receivedNoteProvider, (_, note) {
      if (note == null) return;
      showMessage(
        context,
        '${note.title}\n${note.body.split('\n').first}',
        action: SnackBarAction(label: 'View', onPressed: () => openNote(ref.read(routerProvider).go, note)),
      );
    });
    final stats = ref.watch(statsProvider).value;
    // So their names are there once the first page is.
    ref.listen(marketsProvider, (_, _) {});
    final selecting = location == '/items' && ref.watch(selectionProvider.select((s) => s != null));
    int badge(String path) => switch (path) {
      '/home' when !context.isWide => stats?.openAlerts ?? 0,
      '/review' => (stats?.listingsNeedingReview ?? 0) + (stats?.possibleDuplicates ?? 0),
      '/alerts' => stats?.openAlerts ?? 0,
      _ => 0,
    };
    return Poll(
      every: const Duration(seconds: 30),
      onTick: () => ref.invalidate(statsProvider),
      // Android's back button: Home first, and only from there out of the app.
      child: PopScope(
        canPop: location == '/home',
        onPopInvokedWithResult: (popped, _) {
          if (popped) return;
          final underMore = !context.isWide && location != '/more' && !_selling.any((d) => location.startsWith(d.path));
          context.go(underMore ? '/more' : '/home');
        },
        child: context.isWide ? _wide(badge) : _narrow(context, badge, selecting: selecting),
      ),
    );
  }

  Widget _wide(int Function(String path) badge) => Scaffold(
    body: Row(
      children: [
        _Sidebar(location: location, badge: badge),
        const VerticalDivider(width: 1),
        Expanded(child: child),
      ],
    ),
  );

  Widget _narrow(BuildContext context, int Function(String path) badge, {required bool selecting}) {
    // Adding belongs to the items, and alerts are opened from Home.
    final index = location.startsWith('/alerts') ? 0 : _bar.indexWhere(location.startsWith);
    // A form has its own bar with Save, and "back" asks before it drops what was typed.
    final form = location == _add || location.endsWith('/edit');
    return Scaffold(
      body: child,
      bottomNavigationBar: form
          ? null
          : selecting
          ? const SelectionActions()
          : NavigationBar(
              selectedIndex: index < 0 ? _bar.length : index,
              onDestinationSelected: (i) => context.go(i < _bar.length ? _bar[i] : '/more'),
              destinations: [
                for (final path in _bar)
                  if (path == _add)
                    const NavigationDestination(icon: _AddIcon(), label: 'Add', tooltip: 'Add item')
                  else if (_selling.firstWhere((d) => d.path == path) case final d)
                    NavigationDestination(
                      icon: _Badged(count: badge(d.path), urgent: d.path == '/home', child: Icon(d.icon)),
                      selectedIcon: _Badged(
                        count: badge(d.path),
                        urgent: d.path == '/home',
                        child: Icon(d.selectedIcon),
                      ),
                      label: d.label,
                    ),
                const NavigationDestination(icon: Icon(Icons.more_horiz), label: 'More'),
              ],
            ),
    );
  }
}

/// Not a place to be, so it never looks selected. It stands out instead.
class _AddIcon extends StatelessWidget {
  const _AddIcon();

  @override
  Widget build(BuildContext context) => Container(
    width: 56,
    height: 32,
    decoration: BoxDecoration(color: context.colors.primary, borderRadius: BorderRadius.circular(16)),
    child: Icon(Icons.add, color: context.colors.onPrimary),
  );
}

class _Badged extends StatelessWidget {
  const _Badged({required this.count, required this.child, this.urgent = false});
  final int count;
  final bool urgent;
  final Widget child;

  @override
  Widget build(BuildContext context) => Badge.count(
    count: count,
    isLabelVisible: count > 0,
    backgroundColor: urgent ? context.stickers.sold : context.stickers.price,
    textColor: urgent ? context.stickers.onSold : context.stickers.onPrice,
    child: child,
  );
}

class _Sidebar extends ConsumerWidget {
  const _Sidebar({required this.location, required this.badge});
  final String location;
  final int Function(String path) badge;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(currentUserProvider);
    Widget link(Destination d) {
      final selected = location.startsWith(d.path);
      final count = badge(d.path);
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 1),
        child: ListTile(
          dense: true,
          minTileHeight: 44,
          selected: selected,
          selectedTileColor: context.colors.primaryContainer,
          selectedColor: context.colors.onPrimaryContainer,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
          leading: Icon(selected ? d.selectedIcon : d.icon, size: 20),
          title: Text(d.label, style: context.text.labelLarge?.copyWith(fontSize: 15)),
          trailing: count == 0
              ? null
              : Badge.count(count: count, backgroundColor: context.stickers.price, textColor: context.stickers.onPrice),
          onTap: () => context.go(d.path),
        ),
      );
    }

    return SizedBox(
      width: 240,
      child: Material(
        color: context.colors.surfaceContainerLowest,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 20, 12, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Padding(padding: EdgeInsets.fromLTRB(10, 0, 10, 20), child: Wordmark()),
              for (final d in _selling) link(d),
              const Padding(padding: EdgeInsets.symmetric(horizontal: 12, vertical: 12), child: Divider()),
              for (final d in _setup(
                isAdmin: user?.isAdmin ?? false,
                dev: ref.watch(devModeProvider),
                phone: ref.watch(pushProvider).value?.options != null,
              ))
                link(d),
              const Spacer(),
              link((
                path: '/account',
                label: user?.name ?? 'Account',
                icon: Icons.account_circle_outlined,
                selectedIcon: Icons.account_circle,
              )),
            ],
          ),
        ),
      ),
    );
  }
}

/// What an admin sets up for everyone.
const _server = {'/ai', '/workers', '/users', '/test-data'};

/// Everything that doesn't fit in the phone's bottom bar.
class MorePage extends ConsumerWidget {
  const MorePage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(currentUserProvider);
    final all = _setup(
      isAdmin: user?.isAdmin ?? false,
      dev: ref.watch(devModeProvider),
      phone: ref.watch(pushProvider).value?.options != null,
    );
    final server = all.where((d) => _server.contains(d.path)).toList();
    Widget row(Destination d) => ListTile(
      leading: Icon(d.icon),
      title: Text(d.label),
      trailing: const Icon(Icons.chevron_right),
      onTap: () => context.go(d.path),
    );
    return AppPage(
      title: 'More',
      children: [
        RowsCard(
          children: [
            // Home only shows open ones.
            row(_selling.firstWhere((d) => d.path == '/alerts')),
            for (final d in all)
              if (!_server.contains(d.path)) row(d),
            ListTile(
              leading: const Icon(Icons.account_circle_outlined),
              title: Text(user?.name ?? 'Account'),
              subtitle: Text(user?.email ?? ''),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.go('/account'),
            ),
          ],
        ),
        if (server.isNotEmpty) ...[
          const SectionTitle('Server'),
          RowsCard(children: [for (final d in server) row(d)]),
        ],
      ],
    );
  }
}
