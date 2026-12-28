import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import 'bulk/selection.dart';
import 'bulk/selection_bar.dart';
import 'core/data.dart';
import 'core/marketplaces.dart';
import 'core/session.dart';
import 'theme.dart';
import 'widgets/page.dart';
import 'widgets/poll.dart';
import 'widgets/wordmark.dart';

typedef Destination = ({String path, String label, IconData icon, IconData selectedIcon});

const _selling = <Destination>[
  (path: '/items', label: 'Items', icon: Icons.sell_outlined, selectedIcon: Icons.sell),
  (path: '/review', label: 'Review', icon: Icons.rule_outlined, selectedIcon: Icons.rule),
  (path: '/alerts', label: 'Alerts', icon: Icons.notifications_outlined, selectedIcon: Icons.notifications),
];

List<Destination> _setup({required bool isAdmin, required bool dev}) => [
  (path: '/marketplaces', label: 'Marketplaces', icon: Icons.storefront_outlined, selectedIcon: Icons.storefront),
  (path: '/activity', label: 'Activity', icon: Icons.history, selectedIcon: Icons.history),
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
          ..invalidate(itemProvider)
          ..invalidate(matchesProvider)
          ..invalidate(alertsProvider);
      }
    });

    final stats = ref.watch(statsProvider).value;
    // So their names are there once the first page is.
    ref.listen(marketsProvider, (_, _) {});
    final selecting = location == '/items' && ref.watch(selectionProvider.select((s) => s != null));
    int badge(String path) => switch (path) {
      '/review' => (stats?.listingsNeedingReview ?? 0) + (stats?.possibleDuplicates ?? 0),
      '/alerts' => stats?.openAlerts ?? 0,
      _ => 0,
    };
    return Poll(
      every: const Duration(seconds: 30),
      onTick: () => ref.invalidate(statsProvider),
      // Android's back button: to the items first, and only from there out of the app.
      child: PopScope(
        canPop: location.startsWith('/items'),
        onPopInvokedWithResult: (popped, _) {
          if (popped) return;
          final underMore = !context.isWide && location != '/more' && !_selling.any((d) => location.startsWith(d.path));
          context.go(underMore ? '/more' : '/items');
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
    final index = _selling.indexWhere((d) => location.startsWith(d.path));
    return Scaffold(
      body: child,
      bottomNavigationBar: selecting
          ? const SelectionActions()
          : NavigationBar(
              selectedIndex: index < 0 ? _selling.length : index,
              onDestinationSelected: (i) => context.go(i < _selling.length ? _selling[i].path : '/more'),
              destinations: [
                for (final d in _selling)
                  NavigationDestination(
                    icon: _Badged(count: badge(d.path), child: Icon(d.icon)),
                    selectedIcon: _Badged(count: badge(d.path), child: Icon(d.selectedIcon)),
                    label: d.label,
                  ),
                const NavigationDestination(icon: Icon(Icons.more_horiz), label: 'More'),
              ],
            ),
    );
  }
}

class _Badged extends StatelessWidget {
  const _Badged({required this.count, required this.child});
  final int count;
  final Widget child;

  @override
  Widget build(BuildContext context) => Badge.count(
    count: count,
    isLabelVisible: count > 0,
    backgroundColor: context.stickers.price,
    textColor: context.stickers.onPrice,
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
              for (final d in _setup(isAdmin: user?.isAdmin ?? false, dev: ref.watch(devModeProvider))) link(d),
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

/// Everything that doesn't fit in the phone's bottom bar.
class MorePage extends ConsumerWidget {
  const MorePage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(currentUserProvider);
    return AppPage(
      title: 'More',
      children: [
        RowsCard(
          children: [
            for (final d in _setup(isAdmin: user?.isAdmin ?? false, dev: ref.watch(devModeProvider)))
              ListTile(
                leading: Icon(d.icon),
                title: Text(d.label),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => context.go(d.path),
              ),
          ],
        ),
        const SizedBox(height: 16),
        RowsCard(
          children: [
            ListTile(
              leading: const Icon(Icons.account_circle_outlined),
              title: Text(user?.name ?? 'Account'),
              subtitle: Text(user?.email ?? ''),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => context.go('/account'),
            ),
          ],
        ),
      ],
    );
  }
}
