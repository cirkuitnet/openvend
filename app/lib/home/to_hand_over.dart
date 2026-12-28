import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../theme.dart';
import '../widgets/buttons.dart';
import '../widgets/page.dart';
import '../widgets/photo_view.dart';
import '../widgets/states.dart';
import '../widgets/stickers.dart';
import 'to_do.dart';

/// What sold and still has to be sent or handed to its buyer. It stays until someone taps Done.
class ToHandOver extends ConsumerWidget {
  const ToHandOver({super.key, required this.connected, required this.lost});
  final bool connected;

  /// The server didn't answer the last time.
  final bool lost;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final page = ref.watch(toHandOverProvider);
    // Before the first marketplace there is nothing to say here.
    if (!connected && (page.value?.total ?? 0) == 0) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SectionTitle(
          'To hand over',
          trailing: TextButton(
            onPressed: () {
              ref.read(itemsQueryProvider.notifier).startSold();
              context.go('/items');
            },
            child: const Text('Sold items'),
          ),
        ),
        if (lost && !page.hasValue)
          const RowsCard(children: [ListTile(minTileHeight: 64, title: Text(notKnown))])
        else
          AsyncView(
            value: page,
            onRetry: () => ref.invalidate(toHandOverProvider),
            builder: (page) => RowsCard(
              children: page.sales.isEmpty
                  ? [ListTile(minTileHeight: 64, title: Text(lost ? notKnown : 'Nothing to hand over'))]
                  : [
                      for (final sale in page.sales) _Sale(key: ValueKey(sale.id), sale: sale),
                      if (page.total > page.sales.length && ref.read(toHandOverShownProvider.notifier).canShowMore)
                        ListTile(
                          title: Text('Show more (${count(page.total - page.sales.length)})'),
                          onTap: () => ref.read(toHandOverShownProvider.notifier).more(),
                        ),
                    ],
            ),
          ),
      ],
    );
  }
}

class _Sale extends ConsumerWidget {
  const _Sale({super.key, required this.sale});
  final SaleToHandOver sale;

  Future<void> _done(BuildContext context) async {
    final container = ProviderScope.containerOf(context);
    Future<void> set({required bool handedOver}) async {
      await container
          .read(apiProvider)
          .sales
          .setSaleHandedOver(
            id: sale.id,
            body: SetSaleHandedOverRequest(handedOver: handedOver),
          );
      container
        ..invalidate(toHandOverProvider)
        ..invalidate(statsProvider);
    }

    await set(handedOver: true);
    if (!context.mounted) return;
    final page = Navigator.of(context).context;
    showMessage(
      page,
      '"${sale.title}" is done.',
      action: SnackBarAction(label: 'Undo', onPressed: () => attempt(page, () => set(handedOver: false))),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final markets = ref.watch(marketsProvider);
    final photo = ClipRRect(
      borderRadius: BorderRadius.circular(8),
      child: SizedBox.square(dimension: 64, child: PhotoView(sale.coverPhotoUrl, thumbnail: 64)),
    );
    final title = sale.quantity > 1 ? '${sale.title} (${sale.quantity})' : sale.title;
    return InkWell(
      onTap: () => context.go(sale.itemId == null ? '/review' : '/items/${sale.itemId}'),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
        child: Row(
          spacing: 12,
          children: [
            photo,
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 5,
                children: [
                  Text(
                    title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: context.text.bodyLarge?.copyWith(height: 1.25, fontWeight: FontWeight.w500),
                  ),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (sale.priceCents != null)
                        PriceTag(
                          status: ItemStatus.sold,
                          cents: sale.priceCents,
                          currency: sale.currency ?? defaultCurrency,
                        ),
                      Text('${markets.name(sale.marketplace)} · ${ago(sale.soldAt)}', style: context.text.bodySmall),
                    ],
                  ),
                  if (sale.awaitingPayment) _Line(color: context.stickers.pending, text: 'Not paid yet'),
                  ?_elsewhere(context, markets),
                ],
              ),
            ),
            AsyncButton(label: 'Done', icon: Icons.check, kind: ButtonKind.text, onPressed: () => _done(context)),
          ],
        ),
      ),
    );
  }

  /// Can it still sell somewhere else?
  _Line? _elsewhere(BuildContext context, Markets markets) {
    String on(ElsewhereState state) =>
        {for (final e in sale.elsewhere.where((e) => e.state == state)) markets.name(e.marketplace)}.join(' and ');
    if (sale.elsewhere.isEmpty) return null;
    if (on(ElsewhereState.up) case final names when names.isNotEmpty) {
      return _Line(color: context.stickers.sold, text: 'Still up on $names');
    }
    if (on(ElsewhereState.comingDown) case final names when names.isNotEmpty) {
      return _Line(color: context.stickers.pending, text: 'Taking down on $names');
    }
    return _Line(color: context.stickers.live, text: 'Down everywhere else');
  }
}

class _Line extends StatelessWidget {
  const _Line({required this.color, required this.text});
  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) => Row(
    spacing: 6,
    children: [
      Container(
        width: 8,
        height: 8,
        decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      ),
      Expanded(child: Text(text, style: context.text.bodySmall)),
    ],
  );
}
