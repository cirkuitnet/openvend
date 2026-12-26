import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/api.dart';
import '../../core/errors.dart';
import '../../widgets/dialogs.dart';
import '../../widgets/states.dart';
import '../special.dart';

final ebayPoliciesProvider = FutureProvider.autoDispose.family<EbayPolicies, String>(
  (ref, accountId) => ref.watch(apiProvider).ebay.listEbayPolicies(id: accountId),
);

/// eBay wants every listing to name the seller's own policies, and where the item ships from.
class EbayPolicySettings implements ExtraSettings {
  EbayPolicySettings(this.account);
  final Account account;

  late final _saved = account.settings['ebay'] as Map?;

  /// Someone started on the policies. Until then the page saves without them, as listing starts switched on.
  late bool _needed = _saved != null;
  late String? _shipping = _saved?['shippingPolicyId'] as String?;
  late String? _payment = _saved?['paymentPolicyId'] as String?;
  late String? _returns = _saved?['returnPolicyId'] as String?;
  late final _postalCode = TextEditingController(text: _saved?['postalCode'] as String?);

  @override
  void expect() => _needed = true;

  @override
  Widget build(VoidCallback onEdited) => _Policies(this, onEdited);

  @override
  Map<String, Object?>? toSave() => switch ((_shipping, _payment, _returns, _postalCode.text.trim())) {
    (final shipping?, final payment?, final returns?, final postalCode) when postalCode.isNotEmpty => {
      'ebay': {
        'shippingPolicyId': shipping,
        'paymentPolicyId': payment,
        'returnPolicyId': returns,
        'postalCode': postalCode,
      },
    },
    _ => null,
  };

  @override
  void dispose() => _postalCode.dispose();
}

class _Policies extends ConsumerStatefulWidget {
  const _Policies(this.values, this.onEdited);
  final EbayPolicySettings values;
  final VoidCallback onEdited;

  @override
  ConsumerState<_Policies> createState() => _PoliciesState();
}

class _PoliciesState extends ConsumerState<_Policies> {
  @override
  Widget build(BuildContext context) {
    final values = widget.values;
    final policies = ref.watch(ebayPoliciesProvider(values.account.id));
    return switch (policies) {
      AsyncValue(:final error?) when !policies.isLoading => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 12,
        children: [
          ErrorNote(errorText(error)),
          OutlinedButton(
            onPressed: () => ref.invalidate(ebayPoliciesProvider(values.account.id)),
            child: const Text('Try again'),
          ),
        ],
      ),
      AsyncValue(value: final p?) when !policies.isLoading => () {
        final empty = [
          if (p.shipping.isEmpty) 'shipping',
          if (p.payment.isEmpty) 'payment',
          if (p.returns.isEmpty) 'returns',
        ];
        if (empty.isNotEmpty) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 12,
            children: [
              Text('eBay needs these policies first: ${empty.join(', ')}.'),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    onPressed: () => launchUrl(Uri.parse(p.manageUrl)),
                    icon: const Icon(Icons.open_in_new, size: 18),
                    label: const Text('Add on eBay'),
                  ),
                  TextButton(
                    onPressed: () => ref.invalidate(ebayPoliciesProvider(values.account.id)),
                    child: const Text('Check again'),
                  ),
                ],
              ),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 16,
          children: [
            _policy('Shipping policy', p.shipping, values._shipping, (v) => values._shipping = v),
            _policy('Payment policy', p.payment, values._payment, (v) => values._payment = v),
            _policy('Return policy', p.returns, values._returns, (v) => values._returns = v),
            Field(
              values._postalCode,
              'ZIP code',
              required: values._needed,
              help: 'Where your items ship from. Buyers only see the town.',
              validator: (v) => v.length < 2 || v.length > 12 ? 'Enter a ZIP code' : null,
            ),
          ],
        );
      }(),
      _ => const LoadingState(),
    };
  }

  Widget _policy(String label, List<EbayPolicy> policies, String? value, void Function(String?) set) {
    final known = policies.any((p) => p.id == value) ? value : null;
    // With only one, there is nothing to choose.
    final chosen = known ?? (policies.length == 1 ? policies.single.id : null);
    if (chosen != value) set(chosen);
    return DropdownButtonFormField<String>(
      initialValue: chosen,
      isExpanded: true,
      decoration: InputDecoration(labelText: label),
      items: [for (final p in policies) DropdownMenuItem(value: p.id, child: Text(p.name))],
      validator: (v) => v == null && (widget.values._needed || widget.values._postalCode.text.trim().isNotEmpty)
          ? 'Choose one'
          : null,
      onChanged: (v) {
        setState(() {
          widget.values._needed = true;
          set(v);
        });
        widget.onEdited();
      },
    );
  }
}
