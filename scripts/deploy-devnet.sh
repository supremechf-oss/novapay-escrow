#!/usr/bin/env bash
# NOVAPAY Escrow — devnet deploy with a throwaway deployer (fake SOL only).
# NEVER point this at mainnet. NEVER use a personal wallet key here.
#
# Usage:
#   DEPLOYER_KEYPAIR=/path/to/throwaway-deployer.json \
#   PROGRAM_KEYPAIR=/path/to/program-keypair.json \
#   bash scripts/deploy-devnet.sh
#
# Fund the deployer with ~3 devnet SOL first (https://faucet.solana.com).
set -euo pipefail
cd "$(dirname "$0")/.."

RPC="${DEVNET_RPC:-https://api.devnet.solana.com}"
DEPLOYER="${DEPLOYER_KEYPAIR:?Set DEPLOYER_KEYPAIR to a throwaway devnet keypair path}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:?Set PROGRAM_KEYPAIR to the program keypair path}"

solana config set --url "$RPC" --keypair "$DEPLOYER"
echo "Deployer: $(solana address)"
echo "Balance:  $(solana balance)"
echo "Program:  $(solana address -k "$PROGRAM_KEYPAIR")"

mkdir -p target/deploy
cp "$PROGRAM_KEYPAIR" target/deploy/novapay_escrow-keypair.json
chmod 600 target/deploy/novapay_escrow-keypair.json
trap 'rm -f target/deploy/novapay_escrow-keypair.json' EXIT

anchor build
anchor deploy \
  --provider.cluster "$RPC" \
  --provider.wallet "$DEPLOYER" \
  --program-keypair "$PROGRAM_KEYPAIR"

solana program show "$(solana address -k "$PROGRAM_KEYPAIR")" --url "$RPC"
