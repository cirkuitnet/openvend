import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/errors.dart';
import '../core/format.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/states.dart';
import 'fix_row.dart';
import 'groups.dart';

/// Everything that can't go up until someone does something about it.
class ToFixList extends ConsumerWidget {
  const ToFixList({super.key, required this.query, required this.padding});
  final ItemsQuery query;
  final double padding;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.listen(fixFocusProvider, (old, now) {
      if (old?.group?.key != now.group?.key) ref.invalidate(toFixProvider(query));
    });
    ref.listen(toFixProvider(query), (_, now) {
      // The last one is settled: back to everything else.
      if (now.isLoading || now.value?.total != 0 || ref.read(fixFocusProvider).group == null) return;
      ref.read(fixFocusProvider.notifier).show(null);
    });
    final focus = ref.watch(fixFocusProvider);
    final page = ref.watch(toFixProvider(query));
    return switch (page) {
      AsyncValue(:final value?) when value.items.isEmpty && focus.group == null => SliverToBoxAdapter(
        child: query.text.isEmpty && query.tag == null && query.filters == noFilters
            ? const EmptyState(
                icon: Icons.check,
                title: 'All fixed',
                message: 'Nothing keeps your items from going up.',
              )
            : const EmptyState(icon: Icons.search_off, title: 'Nothing found', message: 'Try fewer words or filters.'),
      ),
      AsyncValue(:final value?) => SliverPadding(
        padding: EdgeInsets.symmetric(horizontal: padding),
        sliver: SliverMainAxisGroup(
          slivers: [
            if (value.failed > 0 && (focus.group == null || focus.group!.kind == FixKind.failed))
              SliverToBoxAdapter(child: _TryAgain(value.failed)),
            SliverToBoxAdapter(child: FixGroups(query: query)),
            if (focus.group?.kind == FixKind.field)
              PinnedHeaderSliver(
                child: FixForMany(page: value, loading: page.isLoading),
              ),
            DecoratedSliver(
              decoration: BoxDecoration(
                color: context.colors.surfaceContainerLowest,
                border: Border.all(color: context.colors.outlineVariant),
                borderRadius: BorderRadius.circular(12),
              ),
              sliver: SliverList.separated(
                itemCount: value.items.length,
                separatorBuilder: (_, _) => const Divider(),
                itemBuilder: (_, i) =>
                    FixRow(key: ValueKey(value.items[i].id), item: value.items[i], shownAt: value.shownAt),
              ),
            ),
          ],
        ),
      ),
      AsyncValue(:final error?) => SliverToBoxAdapter(
        child: ErrorState(message: errorText(error), onRetry: () => ref.invalidate(toFixProvider(query))),
      ),
      _ => const SliverToBoxAdapter(child: LoadingState()),
    };
  }
}

/// One button for all that failed for no fault of the item.
class _TryAgain extends StatelessWidget {
  const _TryAgain(this.failed);
  final int failed;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Row(
      children: [
        Expanded(child: Text("${plural(failed, 'item')} didn't go through.", style: context.text.bodyLarge)),
        AsyncButton(
          label: 'Try again',
          icon: Icons.refresh,
          kind: ButtonKind.outlined,
          onPressed: () async {
            final container = ProviderScope.containerOf(context);
            final again = await container.read(apiProvider).toFix.retryFailedItems();
            refreshInventory(container.invalidate);
            if (context.mounted) showMessage(context, '${plural(again.items, 'item')} back in line.');
          },
        ),
      ],
    ),
  );
}
