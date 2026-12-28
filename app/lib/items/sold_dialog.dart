import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../core/data.dart';
import '../core/format.dart';
import '../core/marketplaces.dart';
import '../widgets/dialogs.dart';
import '../widgets/info_tip.dart';
import '../widgets/money_field.dart';

/// "It sold": where, for how much, how many.
class SoldDialog extends ConsumerStatefulWidget {
  const SoldDialog({super.key, required this.item});
  final ItemDetail item;

  @override
  ConsumerState<SoldDialog> createState() => _SoldDialogState();
}

class _SoldDialogState extends ConsumerState<SoldDialog> {
  late final _price = TextEditingController(text: centsToInput(widget.item.priceCents));
  final _quantity = TextEditingController(text: '1');
  String? _listingId;

  @override
  void dispose() {
    _price.dispose();
    _quantity.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    final accounts = ref.watch(accountsProvider).value ?? const [];
    final live = item.listings.where((l) => isLive(l.status)).toList();
    return FormDialog<SoldResult>(
      title: 'Mark sold',
      submitLabel: 'Mark sold',
      onSubmit: () => ref
          .read(apiProvider)
          .items
          .markItemSold(
            id: item.id,
            body: MarkItemSoldRequest(
              quantity: int.parse(_quantity.text.trim()),
              priceCents: (value: parseCents(_price.text)),
              listingId: (value: _listingId),
            ),
          ),
      children: [
        if (live.isNotEmpty)
          DropdownButtonFormField<String?>(
            initialValue: _listingId,
            isExpanded: true,
            decoration: const InputDecoration(
              labelText: 'Where it sold',
              suffixIcon: InfoTip('Once none are left, OpenVend takes the item down everywhere.'),
            ),
            items: [
              const DropdownMenuItem(value: null, child: Text('Somewhere else, or in person')),
              for (final l in live)
                DropdownMenuItem(
                  value: l.id,
                  child: Text(
                    accounts.where((a) => a.id == l.accountId).firstOrNull?.label ??
                        ref.watch(marketsProvider).name(l.marketplace),
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
            ],
            onChanged: (v) => setState(() => _listingId = v),
          ),
        MoneyField(_price, 'Sale price', currency: item.currency),
        if (item.quantity > 1)
          Field(
            _quantity,
            'How many of ${item.quantity}',
            required: true,
            keyboard: TextInputType.number,
            validator: (v) {
              final n = int.tryParse(v);
              return n == null || n < 1 || n > item.quantity ? 'Enter 1 to ${item.quantity}' : null;
            },
          ),
      ],
    );
  }
}
