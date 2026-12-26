import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/dialogs.dart';
import '../widgets/page.dart';
import '../widgets/states.dart';
import 'ignored_listings.dart';
import 'match_actions.dart';
import 'match_row.dart';

/// What may be the same: imported listings that look like an item, and items that look alike. A
/// wrong link later takes down the wrong listing, so nothing is linked until someone says so.
class ReviewPage extends ConsumerStatefulWidget {
  const ReviewPage({super.key});

  @override
  ConsumerState<ReviewPage> createState() => _ReviewPageState();
}

class _ReviewPageState extends ConsumerState<ReviewPage> {
  bool _ignored = false;
  final _scroll = ScrollController();

  /// Ticked or not, by match. Starts as suggested when a row first appears. From then on only the
  /// person changes it, so a refresh never ticks something behind their back.
  final _ticks = <String, bool>{};

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_maybeLoadMore);
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _maybeLoadMore() {
    if (!mounted || _ignored || !_scroll.hasClients || !_scroll.position.hasContentDimensions) return;
    if (_scroll.position.extentAfter > 900) return;
    unawaited(attempt(context, ref.read(matchesProvider.notifier).loadMore));
  }

  Future<void> _link(List<Match> chosen) async {
    final merges = chosen.where((m) => m.from.kind == MatchKind.item).length;
    if (merges > 0) {
      final ok = await confirm(
        context,
        title: 'Link ${chosen.length}?',
        message: merges == 1
            ? 'One of them is in OpenVend twice and gets merged. That can\'t be undone.'
            : '$merges of them are in OpenVend twice and get merged. That can\'t be undone.',
        action: 'Link ${chosen.length}',
      );
      if (!ok || !mounted) return;
    }
    await linkMatches(context, [for (final m in chosen) (from: m.from, itemId: m.items.first.id)]);
  }

  @override
  Widget build(BuildContext context) {
    if (_ignored) {
      return AppPage(
        title: 'Ignored listings',
        intro: 'OpenVend leaves these alone.',
        actions: [TextButton(onPressed: () => setState(() => _ignored = false), child: const Text('Back to review'))],
        slivers: const [SliverToBoxAdapter(child: IgnoredListings())],
      );
    }
    // Sorting a few leaves room for more, without anyone scrolling.
    ref.listen(matchesProvider, (_, _) => WidgetsBinding.instance.addPostFrameCallback((_) => _maybeLoadMore()));
    final loaded = ref.watch(matchesProvider);
    final matches = loaded.value?.matches ?? const <Match>[];
    for (final m in matches) {
      _ticks.putIfAbsent(m.id, () => m.suggested);
    }
    final chosen = matches.where((m) => m.items.isNotEmpty && _ticks[m.id]!).toList();
    return AppPage(
      title: 'Same item?',
      intro: 'Once linked, a sale on one marketplace takes the item down on the others.',
      controller: _scroll,
      actions: [
        IconButton(
          tooltip: 'Ignored listings',
          icon: const Icon(Icons.visibility_off_outlined),
          onPressed: () => setState(() => _ignored = true),
        ),
        if (matches.isNotEmpty) ...[
          const SizedBox(width: 8),
          AsyncButton(
            label: chosen.isEmpty ? 'Link' : 'Link ${count(chosen.length)}',
            onPressed: chosen.isEmpty ? null : () => _link(chosen),
          ),
        ],
      ],
      slivers: [
        if (matches.isEmpty)
          SliverToBoxAdapter(
            child: AsyncView(
              value: loaded,
              onRetry: () => ref.invalidate(matchesProvider),
              builder: (_) => EmptyState(
                icon: Icons.rule_outlined,
                title: 'All sorted',
                message: 'Imported listings show up here when they look like something you have.',
                action: OutlinedButton(
                  onPressed: () => context.go('/marketplaces'),
                  child: const Text('Go to marketplaces'),
                ),
              ),
            ),
          )
        else
          _Rows(
            matches: matches,
            complete: loaded.requireValue.complete,
            ticked: (m) => _ticks[m.id]!,
            onTick: (m, value) => setState(() => _ticks[m.id] = value),
          ),
      ],
    );
  }
}

/// One card around all rows, which are built when they scroll into view.
class _Rows extends StatelessWidget {
  const _Rows({required this.matches, required this.complete, required this.ticked, required this.onTick});
  final List<Match> matches;

  /// False while there is more to load: the last row says so.
  final bool complete;
  final bool Function(Match) ticked;
  final void Function(Match, bool) onTick;

  @override
  Widget build(BuildContext context) {
    final places = {for (final (i, m) in matches.indexed) m.id: i};
    return DecoratedSliver(
      decoration: BoxDecoration(
        color: context.colors.surfaceContainerLowest,
        border: Border.all(color: context.colors.outlineVariant),
        borderRadius: BorderRadius.circular(12),
      ),
      sliver: SliverList.builder(
        itemCount: matches.length + (complete ? 0 : 1),
        findChildIndexCallback: (key) => key is ValueKey<String> ? places[key.value] : null,
        itemBuilder: (_, i) {
          if (i == matches.length) return const LoadingState();
          final m = matches[i];
          return Column(
            key: ValueKey(m.id),
            children: [
              if (i > 0) const Divider(),
              MatchRow(match: m, ticked: ticked(m), onTick: (value) => onTick(m, value)),
            ],
          );
        },
      ),
    );
  }
}
