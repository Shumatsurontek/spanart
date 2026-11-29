# Confidentialité (brouillon)

**Ce que le site fait de vos sessions.** Rien ne quitte votre appareil tant que vous ne
commandez pas. Le fichier de session est lu dans votre navigateur (ou par la commande, sur
votre machine) et réduit à une liste fermée de nombres et de catégories : nombre d'étapes,
type d'outil, durées, volumes de tokens, échecs. Aucun texte, aucun nom de fichier, aucun
prompt n'est lu.

**Liens partagés.** Un lien de pièce ou de jardin contient cette structure dans la partie de
l'adresse qui suit `#`. Les navigateurs ne transmettent pas cette partie aux serveurs.

**Quand vous commandez un poster.**
- La structure des exécutions figurant sur le poster est envoyée à notre service de commande,
  pour qu'il redessine exactement le poster affiché. Elle est conservée avec la commande.
- Votre nom, votre adresse de livraison et, si vous le donnez, votre email sont envoyés à notre
  service de commande. Ils y sont conservés chiffrés, le temps de les transmettre à
  l'imprimeur Prodigi, puis **effacés dès que Prodigi a pris la commande**. Une commande
  jamais payée est effacée au bout de 24 heures, adresse comprise. Si une commande payée ne
  peut pas partir à l'impression, l'adresse est gardée jusqu'à ce qu'elle soit réglée à la main.
- L'adresse publique du portefeuille qui paie et l'identifiant de la transaction sont
  conservés avec la commande, pendant [À COMPLÉTER]. Nous ne voyons jamais la clé de votre
  portefeuille.
- **Le paiement est public.** Une transaction sur Base est visible de tous, pour toujours :
  le portefeuille payeur, le nôtre, le montant et la date. Elle ne contient ni votre nom ni
  votre adresse postale, mais quiconque connaît votre portefeuille peut voir cet achat.
- Destinataires : Prodigi (impression et livraison), Cloudflare (hébergement du service de
  commande), [À COMPLÉTER : le fournisseur d'accès au réseau Base], qui voit les adresses de
  portefeuille que notre service consulte.

**Mesure d'audience.** [À COMPLÉTER : aucune à ce jour. Si un compteur est activé, il ne
reçoit que le nom de l'événement, sans donnée de session.]

**Cookies.** Le site n'en dépose aucun. Pendant une commande, votre navigateur garde en
mémoire locale le numéro de la commande et l'identifiant de la transaction, pour reprendre le
suivi si vous rechargez la page ; ils sont effacés dès que la commande est confirmée.

**Vos droits.** Accès, rectification, effacement : écrire à [À COMPLÉTER]. Réclamation
possible auprès de la CNIL.

**Responsable du traitement.** [À COMPLÉTER].
