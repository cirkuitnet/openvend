import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../widgets/dialogs.dart';
import '../widgets/money_field.dart';

const _sorts = <(ItemSort?, String)>[
  (null, 'Newest first'),
  (ItemSort.oldest, 'Listed longest ago'),
  (ItemSort.newest, 'Listed most recently'),
  (ItemSort.priceLow, 'Lowest price'),
  (ItemSort.priceHigh, 'Highest price'),
];

/// "None" in the marketplace filter: items that aren't live anywhere.
const _nowhere = 'none';

const _ages = <((int?, int?), String)>[
  ((null, null), 'Any time'),
  ((null, 7), 'Up to a week'),
  ((null, 30), 'Up to 30 days'),
  ((30, null), '30 days or more'),
  ((60, null), '60 days or more'),
  ((90, null), '90 days or more'),
  ((180, null), '180 days or more'),
];

String _missingLabel(ItemMissing m) => switch (m) {
  ItemMissing.photos => 'No photos',
  ItemMissing.price => 'No price',
  ItemMissing.description => 'No description',
  ItemMissing.sku => 'No SKU',
  ItemMissing.betterPhotos => 'Dark or blurry photos',
  _ => m.toJson(),
};

String _marketplaceLabel(String id, Markets markets) =>
    id == _nowhere ? 'Not listed anywhere' : 'On ${markets.name(id)}';

String _ageLabel(int? min, int? max) => switch ((min, max)) {
  (final min?, null) => '$min days or more',
  (null, final max?) => 'Up to ${plural(max, 'day')}',
  _ => '$min to $max days',
};

class SortChip extends ConsumerWidget {
  const SortChip({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final (sort, searching) = ref.watch(itemsQueryProvider.select((q) => (q.sort, q.text.isNotEmpty)));
    String label(ItemSort? value, String name) => value == null && searching ? 'Best match' : name;
    final (_, name) = _sorts.firstWhere((s) => s.$1 == sort, orElse: () => _sorts.first);
    return MenuAnchor(
      menuChildren: [
        for (final (value, name) in _sorts)
          MenuItemButton(
            leadingIcon: Icon(Icons.check, color: value == sort ? null : Colors.transparent),
            onPressed: () => ref.read(itemsQueryProvider.notifier).setSort(value),
            child: Text(label(value, name)),
          ),
      ],
      builder: (_, menu, _) => ActionChip(
        avatar: const Icon(Icons.swap_vert, size: 18),
        label: Text(label(sort, name)),
        tooltip: 'Sort',
        onPressed: () => menu.isOpen ? menu.close() : menu.open(),
      ),
    );
  }
}

class FiltersChip extends ConsumerWidget {
  const FiltersChip({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) => ActionChip(
    avatar: const Icon(Icons.tune, size: 18),
    label: const Text('Filters'),
    onPressed: () => showDialog<void>(context: context, builder: (_) => const _FiltersDialog()),
  );
}

/// What is filtered by right now, each with a way to drop it.
class ActiveFilters extends ConsumerWidget {
  const ActiveFilters({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final f = ref.watch(itemsQueryProvider.select((q) => q.filters));
    void set(ItemFilters next) => ref.read(itemsQueryProvider.notifier).setFilters(next);
    Widget chip(String label, ItemFilters without) => InputChip(
      label: Text(label),
      onPressed: () => showDialog<void>(context: context, builder: (_) => const _FiltersDialog()),
      onDeleted: () => set(without),
      deleteButtonTooltipMessage: 'Remove filter',
    );
    String price(int cents) => money(cents, null);
    return Wrap(
      spacing: 8,
      runSpacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (f.minPriceCents != null || f.maxPriceCents != null)
          chip(
            switch ((f.minPriceCents, f.maxPriceCents)) {
              (final min?, null) => '${price(min)} or more',
              (null, final max?) => 'Up to ${price(max)}',
              (final min, final max) => '${price(min!)} to ${price(max!)}',
            },
            (
              minPriceCents: null,
              maxPriceCents: null,
              marketplace: f.marketplace,
              minDays: f.minDays,
              maxDays: f.maxDays,
              missing: f.missing,
            ),
          ),
        if (f.marketplace case final marketplace?)
          chip(_marketplaceLabel(marketplace, ref.watch(marketsProvider)), (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: null,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: f.missing,
          )),
        if (f.minDays != null || f.maxDays != null)
          chip('For sale ${_ageLabel(f.minDays, f.maxDays).toLowerCase()}', (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: null,
            maxDays: null,
            missing: f.missing,
          )),
        if (f.missing case final missing?)
          chip(_missingLabel(missing), (
            minPriceCents: f.minPriceCents,
            maxPriceCents: f.maxPriceCents,
            marketplace: f.marketplace,
            minDays: f.minDays,
            maxDays: f.maxDays,
            missing: null,
          )),
        TextButton(onPressed: () => set(noFilters), child: const Text('Clear filters')),
      ],
    );
  }
}

class _FiltersDialog extends ConsumerStatefulWidget {
  const _FiltersDialog();

  @override
  ConsumerState<_FiltersDialog> createState() => _FiltersDialogState();
}

class _FiltersDialogState extends ConsumerState<_FiltersDialog> {
  late final _before = ref.read(itemsQueryProvider).filters;
  late final _min = TextEditingController(text: centsToInput(_before.minPriceCents));
  late final _max = TextEditingController(text: centsToInput(_before.maxPriceCents));
  late String? _marketplace = _before.marketplace;
  late (int?, int?) _age = (_before.minDays, _before.maxDays);
  late ItemMissing? _missing = _before.missing;

  @override
  void dispose() {
    _min.dispose();
    _max.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final marketplaces = {
      for (final m in ref.watch(marketplacesProvider).value ?? const <Marketplace>[]) m.id,
      if (_marketplace case final m? when m != _nowhere) m,
    };
    return FormDialog<void>(
      title: 'Filters',
      submitLabel: 'Show items',
      onSubmit: () async => ref.read(itemsQueryProvider.notifier).setFilters((
        minPriceCents: parseCents(_min.text),
        maxPriceCents: parseCents(_max.text),
        marketplace: _marketplace,
        minDays: _age.$1,
        maxDays: _age.$2,
        missing: _missing,
      )),
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 12,
          children: [
            Expanded(child: MoneyField(_min, 'Price from', currency: defaultCurrency)),
            Expanded(child: MoneyField(_max, 'Price to', currency: defaultCurrency)),
          ],
        ),
        DropdownButtonFormField<String?>(
          initialValue: _marketplace,
          decoration: const InputDecoration(labelText: 'Listed on'),
          items: [
            const DropdownMenuItem(child: Text('Anywhere or nowhere')),
            for (final m in marketplaces) DropdownMenuItem(value: m, child: Text(ref.watch(marketsProvider).name(m))),
            const DropdownMenuItem(value: _nowhere, child: Text('Not listed anywhere')),
          ],
          onChanged: (v) => _marketplace = v,
        ),
        DropdownButtonFormField<(int?, int?)>(
          initialValue: _age,
          decoration: const InputDecoration(labelText: 'For sale'),
          items: [
            for (final (days, label) in _ages) DropdownMenuItem(value: days, child: Text(label)),
            // Set by the AI search.
            if (!_ages.any((a) => a.$1 == _age))
              DropdownMenuItem(value: _age, child: Text(_ageLabel(_age.$1, _age.$2))),
          ],
          onChanged: (v) => _age = v!,
        ),
        DropdownButtonFormField<ItemMissing?>(
          initialValue: _missing,
          decoration: const InputDecoration(labelText: 'Still to do'),
          items: [
            const DropdownMenuItem(child: Text('Show all')),
            for (final m in [
              ItemMissing.photos,
              ItemMissing.betterPhotos,
              ItemMissing.price,
              ItemMissing.description,
              ItemMissing.sku,
            ])
              DropdownMenuItem(value: m, child: Text(_missingLabel(m))),
          ],
          onChanged: (v) => _missing = v,
        ),
      ],
    );
  }
}

/// Say what you're looking for. The AI sets the search and filters, which stay visible and editable.
class SmartSearchDialog extends ConsumerStatefulWidget {
  const SmartSearchDialog({super.key, this.initial = ''});
  final String initial;

  @override
  ConsumerState<SmartSearchDialog> createState() => _SmartSearchDialogState();
}

class _SmartSearchDialogState extends ConsumerState<SmartSearchDialog> {
  late final _text = TextEditingController(text: widget.initial);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FormDialog<void>(
    title: 'Search',
    submitLabel: 'Search',
    onSubmit: () async {
      final found = await ref.read(apiProvider).ai.smartSearch(body: SmartSearchRequest(text: _text.text.trim()));
      if (mounted) ref.read(itemsQueryProvider.notifier).apply(found);
    },
    children: [
      Field(
        _text,
        'What you are looking for',
        required: true,
        autofocus: true,
        hint: 'Blue dresses under \$30',
        help:
            'For example "winter coats that have been up for two months". It sets the filters for you, and you can '
            'change them afterwards.',
      ),
    ],
  );
}
